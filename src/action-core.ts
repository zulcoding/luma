/**
 * Luma workspace action core (Step 3).
 *
 * Pure, DOM-free executor for the luma-action contract (CONTRACTS.md
 * section 3), kept as a JS source string so the exact same code runs
 * in the browser client (embedded by app-page.ts) and in unit tests
 * (evaluated by test/action-core.test.ts). No DOM, no fetch, no
 * localStorage: it mutates a plain state object
 * {spaces, groups, threads, tasks, studio, prefs, actionLedger}
 * and returns structured results. The client wrapper owns confirm
 * cards, undo toasts, persistence and rendering.
 *
 * Envelope: {action, requestId, actor, params, baseRevision?}
 * Result:   {requestId, ok, entityId?, summary, reason?, data?}
 * reason:   not_found | ambiguous | conflict | denied | invalid |
 *           duplicate | perlu_konfirmasi
 *
 * Safety tiers: read (no mutation), write (undo snapshot returned),
 * destructive (needs env.confirmed, else needsConfirm is returned
 * and nothing mutates). Idempotency: last 200 requestIds + results
 * are kept in state.actionLedger; a repeated requestId returns the
 * cached result with duplicate:true and mutates nothing.
 * Conflicts: entities carry rev + _fieldRev; a stale baseRevision
 * only conflicts when a field this action writes changed after the
 * revision the actor saw. User value is always kept on conflict.
 *
 * NOTE: this source is embedded into the app-page template literal,
 * so it must never contain a backtick, a dollar-brace sequence, or
 * a script-closing tag. Plain string concatenation only.
 */
export const ACTION_CORE_JS = String.raw`
/* ================= luma-action core (Step 3, pure) ================= */
var LUMA_READ_ACTIONS={search_workspace:1,summarize_thread:1,read_transcript:1};
var LUMA_WRITE_ACTIONS={create_thread:1,rename_thread:1,pin_thread:1,unpin_thread:1,
  move_thread:1,reply_thread:1,create_group:1,rename_group:1,delete_group:1,
  create_space:1,rename_space:1,create_task:1,update_task:1,cancel_task:1,
  create_studio_doc:1,edit_studio_doc:1,create_studio_item:1,edit_studio_item:1};
var LUMA_DESTRUCTIVE_ACTIONS={delete_thread:1,delete_space:1};
/* Navigation: prefs-only, no undo toast; client applies UI side
   effects (studio drawer, group uncollapse, bottom-nav sync) from
   result.data. */
var LUMA_NAV_ACTIONS={open_thread:1,open_space:1,open_group:1,open_view:1};
function lumaActClone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function lumaActStr(v,max){var s=typeof v==="string"?v.trim():"";return max?s.slice(0,max):s;}
function lumaActTouch(e,fields,now){
  if(!e)return;
  e.rev=(typeof e.rev==="number"?e.rev:0)+1;
  e.updatedAt=now||Date.now();
  if(!e._fieldRev||typeof e._fieldRev!=="object")e._fieldRev={};
  (fields||[]).forEach(function(f){e._fieldRev[f]=e.rev;});
}
function lumaActEnsureRevs(state){
  /* Legacy entities get rev 0 and every known field stamped at the
     current rev, so a stale baseRevision only conflicts on fields
     a tracked mutation actually touched afterwards. */
  var fields={spaces:["name","deleted"],groups:["name","deleted"],
    threads:["title","pinned","spaceId","groupId","messages","deleted"],
    tasks:["steps"]};
  ["spaces","groups","threads","tasks"].forEach(function(k){
    (state[k]||[]).forEach(function(e){
      if(typeof e.rev!=="number")e.rev=0;
      if(!e._fieldRev||typeof e._fieldRev!=="object")e._fieldRev={};
      fields[k].forEach(function(f){
        if(typeof e._fieldRev[f]!=="number")e._fieldRev[f]=e.rev;});
    });
  });
  if(state.studio)["docs","decks","visuals"].forEach(function(k){
    (state.studio[k]||[]).forEach(function(e){
      if(typeof e.rev!=="number")e.rev=0;
      if(!e._fieldRev||typeof e._fieldRev!=="object")e._fieldRev={};
      ["title","body"].forEach(function(f){
        if(typeof e._fieldRev[f]!=="number")e._fieldRev[f]=e.rev;});
    });
  });
  if(!Array.isArray(state.actionLedger))state.actionLedger=[];
  return state;
}
function lumaActConflict(e,baseRevision,fields){
  if(baseRevision==null||typeof baseRevision!=="number"||!e)return false;
  var rev=typeof e.rev==="number"?e.rev:0;
  if(baseRevision===rev)return false;
  if(baseRevision>rev)return true;
  var fr=e._fieldRev||{};
  for(var i=0;i<fields.length;i++){
    var at=typeof fr[fields[i]]==="number"?fr[fields[i]]:0;
    if(at>baseRevision)return true;
  }
  return false;
}
function lumaActRecord(state,result){
  if(!result||!result.requestId)return result;
  if(!Array.isArray(state.actionLedger))state.actionLedger=[];
  var exists=state.actionLedger.some(function(x){return x.requestId===result.requestId;});
  if(!exists){
    var entry={requestId:result.requestId,ok:!!result.ok,
      entityId:result.entityId||null,summary:result.summary||"",
      reason:result.reason||null};
    /* Keep result data so a duplicate requestId replays the SAME
       payload (e.g. search hits), capped to bound ledger size. */
    if(result.data!==undefined){
      try{
        if(JSON.stringify(result.data).length<=8000)entry.data=result.data;
      }catch(e){}
    }
    state.actionLedger.push(entry);
    if(state.actionLedger.length>200)
      state.actionLedger=state.actionLedger.slice(-200);
  }
  return result;
}
function lumaActCached(state,requestId){
  if(!requestId||!Array.isArray(state.actionLedger))return null;
  for(var i=state.actionLedger.length-1;i>=0;i--){
    var x=state.actionLedger[i];
    if(x.requestId===requestId){
      var r={requestId:requestId,ok:!!x.ok,summary:x.summary||"",duplicate:true};
      if(x.entityId)r.entityId=x.entityId;
      if(x.reason)r.reason=x.reason;
      if(x.data!==undefined)r.data=x.data;
      return r;
    }
  }
  return null;
}
/* Name resolution: id first, then exact name, then case-insensitive
   unique name. Returns {item} | {error:"not_found"} |
   {error:"ambiguous", candidates:[names]}. */
function lumaActResolve(list,id,name,nameKey){
  nameKey=nameKey||"name";
  if(id){
    var byId=list.filter(function(x){return x.id===id;})[0];
    return byId?{item:byId}:{error:"not_found"};
  }
  if(!name)return{error:"not_found"};
  var exact=list.filter(function(x){return x[nameKey]===name;});
  if(exact.length===1)return{item:exact[0]};
  if(exact.length>1)return{error:"ambiguous",
    candidates:exact.map(function(x){return x[nameKey];})};
  var lower=String(name).toLowerCase();
  var ci=list.filter(function(x){
    return String(x[nameKey]||"").toLowerCase()===lower;});
  if(ci.length===1)return{item:ci[0]};
  if(ci.length>1)return{error:"ambiguous",
    candidates:ci.map(function(x){return x[nameKey];})};
  /* Prefix match beats substring: "Belanja" -> "Belanja mingguan"
     even when clutter threads merely contain the word. */
  var prefix=list.filter(function(x){
    return String(x[nameKey]||"").toLowerCase().indexOf(lower)===0;});
  if(prefix.length===1)return{item:prefix[0]};
  if(prefix.length>1){
    var sorted=prefix.slice().sort(function(a,b){
      return String(a[nameKey]).length-String(b[nameKey]).length;});
    if(String(sorted[0][nameKey]).length<String(sorted[1][nameKey]).length)
      return{item:sorted[0]};
    return{error:"ambiguous",
      candidates:prefix.map(function(x){return x[nameKey];})};
  }
  /* Unique partial (substring) match: agents often refer to a thread
     by a shortened name ("Belanja" for "Belanja mingguan"). */
  var partial=list.filter(function(x){
    return String(x[nameKey]||"").toLowerCase().indexOf(lower)>=0;});
  if(partial.length===1)return{item:partial[0]};
  if(partial.length>1)return{error:"ambiguous",
    candidates:partial.map(function(x){return x[nameKey];})};
  return{error:"not_found"};
}
function lumaActFail(requestId,reason,summary){
  return{requestId:requestId,ok:false,reason:reason,summary:summary};
}
function lumaActResolveFail(requestId,res,label,name){
  if(res.error==="ambiguous")
    return lumaActFail(requestId,"ambiguous",
      label+" '"+name+"' ambigu, ada "+res.candidates.length+
      " yang cocok. Sebutkan lebih spesifik.");
  return lumaActFail(requestId,"not_found",
    label+(name?" '"+name+"'":"")+" tidak ditemukan.");
}
function lumaActThread(state,p,fallbackActive){
  var name=p.threadName||p.thread||null;
  if(p.threadId||name)
    return lumaActResolve(state.threads,p.threadId,name,"title");
  if(fallbackActive&&state.prefs&&state.prefs.activeThreadId)
    return lumaActResolve(state.threads,state.prefs.activeThreadId,null,"title");
  return{error:"not_found"};
}
function lumaActStudioList(state,kind){
  if(!state.studio)state.studio={docs:[],decks:[],visuals:[]};
  if(kind==="slides")return state.studio.decks||(state.studio.decks=[]);
  if(kind==="visual")return state.studio.visuals||(state.studio.visuals=[]);
  return state.studio.docs||(state.studio.docs=[]);
}
function lumaActStudioKind(action,p){
  if(action==="create_studio_doc"||action==="edit_studio_doc")return"doc";
  var k=lumaActStr(p.kind);
  return(k==="slides"||k==="visual")?k:"doc";
}
function lumaActDocSections(body,uid){
  var parts=String(body||"").split(/\n{2,}/).map(function(s){return s.trim();})
    .filter(function(s){return s;});
  if(!parts.length)parts=[""];
  return parts.map(function(part,i){
    var lines=part.split("\n");
    if(lines.length>1&&lines[0].length<=60&&i<20)
      return{id:uid("sec"),heading:lines[0].trim(),
        body:lines.slice(1).join("\n").trim()};
    return{id:uid("sec"),heading:i===0?"Isi":"Bagian "+(i+1),body:part};
  });
}
/* A nested batch must not hide a destructive operation from the gate. */
function lumaActBatchNeedsConfirm(ops){
  return Array.isArray(ops)&&(ops.length>5||ops.some(function(op){
    if(!op)return false;
    return op.action==="delete_thread"||op.action==="delete_space"||
      op.action==="delete_group"||(op.action==="reorganize_workspace"&&
        lumaActBatchNeedsConfirm((op.params||op).ops));
  }));
}
/* Snapshot delete identities before the user decides. Both nested params
   and flat ops use the same param precedence as the batch executor. */
function lumaActBindDeletes(state,act){
  var impact=[],failure=null;
  function bind(op){
    if(!op||failure)return op;
    var p=op.params||op;
    if(op.action==="reorganize_workspace"&&Array.isArray(p.ops))
      return Object.assign({},op,{params:Object.assign({},p,{ops:p.ops.map(bind)})});
    var match,idKey,name,label;
    if(op.action==="delete_thread"){
      match=lumaActThread(state,p,true);idKey="threadId";
      name=p.threadName||p.thread;label="Thread";
    }else if(op.action==="delete_space"){
      match=lumaActResolve(state.spaces,p.spaceId,p.spaceName);idKey="spaceId";
      name=p.spaceName;label="Space";
    }else if(op.action==="delete_group"){
      match=lumaActResolve(state.groups,p.groupId,p.groupName);idKey="groupId";
      name=p.groupName;label="Grup";
    }else return op;
    if(!match.item){
      failure=lumaActResolveFail(act.requestId,match,label,name);
      return op;
    }
    impact.push("Hapus "+label+" '"+(idKey==="threadId"?match.item.title:match.item.name)+"'.");
    var params=Object.assign({},p);
    params[idKey]=match.item.id;
    return Object.assign({},op,{params:params});
  }
  return{act:bind(act),impact:impact,failure:failure};
}
/* Tier + impact, resolved against current state. Destructive:
   delete_thread, delete_space, delete_group when non-empty,
   reorganize_workspace with >5 ops or any delete inside. */
function lumaActTier(state,act){
  var p=(act&&act.params)||{};
  var a=act?act.action:"";
  if(LUMA_READ_ACTIONS[a])return{tier:"read",impact:[]};
  if(LUMA_NAV_ACTIONS[a])return{tier:"navigate",impact:[]};
  if(a==="delete_thread"){
    var rt=lumaActThread(state,p,true);
    if(!rt.item)return{tier:"write",impact:[]};
    return{tier:"destructive",title:"Hapus thread '"+rt.item.title+"'?",
      impact:["Thread '"+rt.item.title+"' dihapus permanen.",
        (rt.item.messages||[]).length+" pesan ikut terhapus."]};
  }
  if(a==="delete_space"){
    var rs=lumaActResolve(state.spaces,p.spaceId,p.spaceName);
    if(!rs.item)return{tier:"write",impact:[]};
    var th=state.threads.filter(function(t){return t.spaceId===rs.item.id;});
    var gr=state.groups.filter(function(g){return g.spaceId===rs.item.id;});
    return{tier:"destructive",title:"Hapus space '"+rs.item.name+"'?",
      impact:["Space '"+rs.item.name+"' dihapus.",
        th.length+" thread dipindahkan ke space lain (Tanpa grup).",
        gr.length+" grup di space ini dihapus."]};
  }
  if(a==="delete_group"){
    var rg=lumaActResolve(state.groups,p.groupId,p.groupName);
    if(!rg.item)return{tier:"write",impact:[]};
    var n=state.threads.filter(function(t){return t.groupId===rg.item.id;}).length;
    if(n===0)return{tier:"write",impact:[]};
    return{tier:"destructive",title:"Hapus grup '"+rg.item.name+"'?",
      impact:["Grup '"+rg.item.name+"' dihapus.",
        n+" thread di dalamnya menjadi Tanpa grup (tidak ikut terhapus)."]};
  }
  if(a==="reorganize_workspace"){
    var ops=Array.isArray(p.ops)?p.ops:[];
    if(lumaActBatchNeedsConfirm(ops))
      return{tier:"destructive",title:"Terapkan "+ops.length+" perubahan workspace?",
        impact:ops.map(function(o){return "• "+(o&&o.action?o.action:"?");})};
    return{tier:"write",impact:[]};
  }
  if(LUMA_WRITE_ACTIONS[a])return{tier:"write",impact:[]};
  return{tier:"unknown",impact:[]};
}
function lumaActSnapshot(state){
  return lumaActClone({spaces:state.spaces,groups:state.groups,
    threads:state.threads,tasks:state.tasks,studio:state.studio,
    prefs:state.prefs});
}
/* Guarded undo (P1-03): undo = {before, after} snapshots. Only
   entities the action actually changed are restored, and only if
   their current revision/content still equals the after-state.
   If the user edited an entity since, it is SKIPPED (user value
   kept) and reported in skipped[] so the client can toast a
   conflict instead of silently overwriting newer work. Entities
   the action did not touch are never restored, so unrelated
   changes made after the action survive undo. Restored entities
   carry before-content (incl. updatedAt) but rev/_fieldRev are
   advanced MONOTONICALLY beyond every prior revision (before,
   after, current): undo is a new revision, never a rewind, so
   stale baseRevision actors still conflict instead of matching
   a recycled rev.
   Dependency guard (no orphans): a created entity is NOT removed
   while anything that survives undo still references it (thread
   -> group/space, group -> space, prefs -> thread/space) — e.g.
   undoing create_group after the user filed a thread in it, or
   undoing move_thread into auto-created space+group when the
   edited thread is skipped. Keeping a child can in turn keep
   its parent (fixpoint). A restore whose parent no longer exists
   after undo is skipped instead of orphaning the entity, and a
   final integrity sweep repairs any remaining dangling refs.
   Legacy plain snapshots (no before/after) restore wholesale for
   compat, with the same integrity sweep. */
function lumaActUndoCollections(){
  return [["spaces",function(s){return s.spaces;}],
    ["groups",function(s){return s.groups;}],
    ["threads",function(s){return s.threads;}],
    ["tasks",function(s){return s.tasks;}],
    ["studio.docs",function(s){return s.studio?s.studio.docs:null;}],
    ["studio.decks",function(s){return s.studio?s.studio.decks:null;}],
    ["studio.visuals",function(s){return s.studio?s.studio.visuals:null;}]];
}
function lumaActSameEntity(a,b){
  if(!a||!b)return a===b;
  if(typeof a.rev==="number"&&typeof b.rev==="number"&&a.rev!==b.rev)
    return false;
  return JSON.stringify(a)===JSON.stringify(b);
}
/* Parent references of an entity: [{collection,id}]. */
function lumaActRefs(name,e){
  var refs=[];
  if(!e)return refs;
  if(name==="threads"){
    if(e.spaceId)refs.push({collection:"spaces",id:e.spaceId});
    if(e.groupId)refs.push({collection:"groups",id:e.groupId});
  }else if(name==="groups"){
    if(e.spaceId)refs.push({collection:"spaces",id:e.spaceId});
  }
  return refs;
}
/* Repair dangling refs in-place: thread in missing/mismatched
   group -> Tanpa grup; thread/group in missing space -> first
   space; prefs pointing at missing thread/space -> fallback.
   Rev/fieldRev are touched for entity repairs so conflict
   detection sees the change. Returns repaired labels. */
function lumaActIntegrity(state){
  var repaired=[];
  var spaces=state.spaces||[],groups=state.groups||[],
    threads=state.threads||[];
  function has(list,id){return list.some(function(e){return e.id===id;});}
  groups.forEach(function(g){
    if(g.spaceId&&!has(spaces,g.spaceId)&&spaces.length){
      g.spaceId=spaces[0].id;lumaActTouch(g,["spaceId"]);
      repaired.push("integrity:groups:"+g.id);
    }
  });
  threads.forEach(function(t){
    var fields=[];
    if(t.spaceId&&!has(spaces,t.spaceId)&&spaces.length){
      t.spaceId=spaces[0].id;fields.push("spaceId");
    }
    if(t.groupId){
      var g=groups.filter(function(x){return x.id===t.groupId;})[0];
      if(!g||g.spaceId!==t.spaceId){t.groupId=null;fields.push("groupId");}
    }
    if(fields.length){
      lumaActTouch(t,fields);repaired.push("integrity:threads:"+t.id);
    }
  });
  if(state.prefs){
    if(state.prefs.activeSpaceId&&!has(spaces,state.prefs.activeSpaceId))
      state.prefs.activeSpaceId=spaces.length?spaces[0].id:null;
    if(state.prefs.activeThreadId&&
        !has(threads,state.prefs.activeThreadId)){
      var inSpace=threads.filter(function(t){
        return t.spaceId===state.prefs.activeSpaceId;});
      state.prefs.activeThreadId=inSpace.length?inSpace[0].id:
        (threads.length?threads[0].id:null);
    }
  }
  return repaired;
}
/* Advance restored rev/_fieldRev beyond all priors. next =
   max(rev and _fieldRev values across before/after/current)+1;
   every known field is stamped at next. Entities with no rev
   anywhere are left untouched. */
function lumaActAdvanceRev(restored,priors){
  var maxRev=-1,fields={};
  (priors||[]).forEach(function(e){
    if(!e)return;
    if(typeof e.rev==="number"&&e.rev>maxRev)maxRev=e.rev;
    var fr=e._fieldRev;
    if(fr&&typeof fr==="object")Object.keys(fr).forEach(function(f){
      fields[f]=1;
      if(typeof fr[f]==="number"&&fr[f]>maxRev)maxRev=fr[f];
    });
  });
  if(maxRev<0)return restored;
  var next=maxRev+1;
  restored.rev=next;
  if(!restored._fieldRev||typeof restored._fieldRev!=="object")
    restored._fieldRev={};
  Object.keys(restored._fieldRev).forEach(function(f){fields[f]=1;});
  Object.keys(fields).forEach(function(f){
    restored._fieldRev[f]=next;});
  return restored;
}
function lumaActRestore(state,undo){
  var ledger=state.actionLedger;
  if(!undo||!undo.before||!undo.after){
    var snap=undo||{};
    var curById={};
    lumaActUndoCollections().forEach(function(pair){
      var list=pair[1](state)||[];
      list.forEach(function(e){if(e&&e.id)curById[pair[0]+":"+e.id]=e;});
    });
    state.spaces=lumaActClone(snap.spaces);
    state.groups=lumaActClone(snap.groups);
    state.threads=lumaActClone(snap.threads);
    state.tasks=lumaActClone(snap.tasks);
    state.studio=lumaActClone(snap.studio);
    state.prefs=lumaActClone(snap.prefs);
    lumaActUndoCollections().forEach(function(pair){
      var list=pair[1](state)||[];
      list.forEach(function(e){
        if(e&&e.id)lumaActAdvanceRev(e,
          [e,curById[pair[0]+":"+e.id]]);
      });
    });
    lumaActIntegrity(state);
    state.actionLedger=ledger;
    return{restored:["*"],skipped:[]};
  }
  var before=undo.before,after=undo.after;
  var restored=[],skipped=[];
  /* Phase 1: plan per changed entity. decision: remove (created
     by action, unchanged), restore (modified/deleted, unchanged),
     skip (edited since / already gone / recreated). */
  var plan=[];
  lumaActUndoCollections().forEach(function(pair){
    var name=pair[0],get=pair[1];
    var curList=get(state),befList=get(before)||[],aftList=get(after)||[];
    if(!Array.isArray(curList))return;
    function byId(list){var m={};list.forEach(function(e){
      if(e&&e.id)m[e.id]=e;});return m;}
    var cur=byId(curList),bef=byId(befList),aft=byId(aftList);
    var ids={};
    Object.keys(bef).forEach(function(id){ids[id]=1;});
    Object.keys(aft).forEach(function(id){ids[id]=1;});
    Object.keys(ids).forEach(function(id){
      var b=bef[id],a=aft[id],c=cur[id];
      if(b&&a&&lumaActSameEntity(b,a))return; /* untouched */
      var entry={name:name,list:curList,id:id,b:b,a:a,c:c,
        label:name+":"+id,decision:"skip"};
      if(a&&!b){ /* created by action */
        if(!c)return; /* already gone: nothing to undo */
        if(lumaActSameEntity(c,a))entry.decision="remove";
      }else if(b&&!a){ /* deleted by action */
        if(!c)entry.decision="restore";
      }else if(b&&a){ /* modified */
        if(c&&lumaActSameEntity(c,a))entry.decision="restore";
      }
      plan.push(entry);
    });
  });
  /* prefs: no rev; restore only if unchanged since the action. */
  var prefsChanged=
    JSON.stringify(before.prefs)!==JSON.stringify(after.prefs);
  var prefsRestore=prefsChanged&&
    JSON.stringify(state.prefs)===JSON.stringify(after.prefs);
  /* Phase 2: dependency fixpoint. Effective referencers are the
     entities as they will exist after undo: restored entities use
     their before-version, skipped/untouched use current, removed
     entities do not count. A removal referenced by a survivor is
     downgraded to skip; that can keep its own parent alive, so
     iterate until stable. A restore whose parent will not exist
     after undo is downgraded to skip (no orphans). */
  function planEntry(name,id){
    for(var i=0;i<plan.length;i++)
      if(plan[i].name===name&&plan[i].id===id)return plan[i];
    return null;
  }
  function existsAfter(name,id){
    var e=planEntry(name,id);
    if(e)return e.decision!=="remove"&&(!!e.c||e.decision==="restore");
    var list=name==="spaces"?state.spaces:
      name==="groups"?state.groups:state.threads;
    return (list||[]).some(function(x){return x.id===id;});
  }
  function effectiveRefs(){
    var refs=[];
    [["spaces",state.spaces],["groups",state.groups],
     ["threads",state.threads]].forEach(function(pair){
      (pair[1]||[]).forEach(function(ent){
        var e=planEntry(pair[0],ent.id);
        if(e&&e.decision==="remove")return;
        var version=(e&&e.decision==="restore")?e.b:ent;
        lumaActRefs(pair[0],version).forEach(function(r){refs.push(r);});
      });
    });
    /* Entities re-added by undo reference their before parents. */
    plan.forEach(function(e){
      if(e.decision==="restore"&&!e.c)
        lumaActRefs(e.name,e.b).forEach(function(r){refs.push(r);});
    });
    var prefs=prefsRestore?before.prefs:state.prefs;
    if(prefs){
      if(prefs.activeSpaceId)
        refs.push({collection:"spaces",id:prefs.activeSpaceId});
      if(prefs.activeThreadId)
        refs.push({collection:"threads",id:prefs.activeThreadId});
    }
    return refs;
  }
  var changed=true;
  while(changed){
    changed=false;
    var refs=effectiveRefs();
    plan.forEach(function(e){
      if(e.decision==="remove"){
        var referenced=refs.some(function(r){
          return r.collection===e.name&&r.id===e.id;});
        if(referenced){e.decision="skip";changed=true;}
      }else if(e.decision==="restore"){
        var orphan=lumaActRefs(e.name,e.b).some(function(r){
          return !existsAfter(r.collection,r.id);});
        if(orphan){e.decision="skip";changed=true;}
      }
    });
  }
  /* Phase 3: apply. Restore = before-content with rev/_fieldRev
     advanced monotonically beyond before/after/current. */
  plan.forEach(function(e){
    if(e.decision==="remove"){
      var idx=e.list.indexOf(e.c);
      if(idx>=0)e.list.splice(idx,1);
      restored.push(e.label);
    }else if(e.decision==="restore"){
      var restoredEnt=lumaActAdvanceRev(lumaActClone(e.b),
        [e.b,e.a,e.c]);
      if(e.c)e.list[e.list.indexOf(e.c)]=restoredEnt;
      else e.list.push(restoredEnt);
      restored.push(e.label);
    }else skipped.push(e.label);
  });
  if(prefsChanged){
    if(prefsRestore){
      state.prefs=lumaActClone(before.prefs);restored.push("prefs");
    }else skipped.push("prefs");
  }
  lumaActIntegrity(state).forEach(function(l){restored.push(l);});
  state.actionLedger=ledger;
  return{restored:restored,skipped:skipped};
}
/* Main executor. env: {now, uid, confirmed}. Returns
   {result, tier, impact, undo?, needsConfirm?}. */
function lumaActExecute(state,act,env){
  env=env||{};
  var now=env.now||Date.now();
  var uid=env.uid||function(p){return(p||"id")+"-"+now.toString(36)+"-"+
    Math.random().toString(36).slice(2,8);};
  act=act||{};
  var a=act.action;
  var p=act.params||{};
  var requestId=act.requestId||uid("req");
  lumaActEnsureRevs(state);
  var cached=lumaActCached(state,requestId);
  if(cached)return{result:cached,tier:"read",impact:[],duplicate:true};
  var tierInfo=lumaActTier(state,act);
  if(tierInfo.tier==="unknown"){
    var bad=lumaActFail(requestId,"invalid","Aksi '"+a+"' tidak dikenal.");
    lumaActRecord(state,bad);
    return{result:bad,tier:"unknown",impact:[]};
  }
  if(tierInfo.tier==="destructive"&&!env.confirmed){
    return{result:lumaActFail(requestId,"perlu_konfirmasi",
      "Aksi destruktif menunggu konfirmasi pengguna."),
      tier:"destructive",impact:tierInfo.impact,title:tierInfo.title,
      needsConfirm:true};
  }
  var undo=(tierInfo.tier==="read"||tierInfo.tier==="navigate")
    ?null:lumaActSnapshot(state);
  var result=null;
  function fail(reason,summary){result=lumaActFail(requestId,reason,summary);}
  function ok(summary,entityId,data){
    result={requestId:requestId,ok:true,summary:summary};
    if(entityId)result.entityId=entityId;
    if(data)result.data=data;
  }
  function conflict(e,fields,label){
    if(lumaActConflict(e,act.baseRevision,fields)){
      fail("conflict",label+" sudah diubah pengguna sejak terakhir dilihat; "+
        "nilai pengguna dipertahankan, aksi dibatalkan.");
      return true;
    }
    return false;
  }
  function resolveSpace(required){
    if(p.spaceId||p.spaceName){
      var r=lumaActResolve(state.spaces,p.spaceId,p.spaceName);
      if(!r.item){result=lumaActResolveFail(requestId,r,"Space",p.spaceName);return null;}
      return r.item;
    }
    if(required){
      var cur=state.spaces.filter(function(s){
        return s.id===(state.prefs||{}).activeSpaceId;})[0]||state.spaces[0];
      return cur||null;
    }
    return null;
  }
  function resolveGroup(space){
    if(p.groupId||p.groupName){
      var pool=space?state.groups.filter(function(g){return g.spaceId===space.id;})
        :state.groups;
      var r=lumaActResolve(pool,p.groupId,p.groupName);
      if(!r.item){result=lumaActResolveFail(requestId,r,"Grup",p.groupName);return null;}
      return r.item;
    }
    return null;
  }

  if(a==="search_workspace"){
    var q=lumaActStr(p.query).toLowerCase();
    if(!q)fail("invalid","Kata kunci pencarian kosong.");
    else{
      var hits=[];
      state.threads.forEach(function(t){
        var inTitle=t.title.toLowerCase().indexOf(q)>=0;
        var snippet=null;
        (t.messages||[]).forEach(function(m){
          if(snippet)return;
          var text=m.transcript?m.transcript.turns.map(function(x){return x.text;}).join(" ")
            :(m.text||"");
          var idx=text.toLowerCase().indexOf(q);
          if(idx>=0)snippet=text.slice(Math.max(0,idx-24),idx+q.length+36);
        });
        if(inTitle||snippet)hits.push({kind:"thread",id:t.id,title:t.title,
          snippet:snippet||null});
      });
      [["docs","doc"],["decks","slides"],["visuals","visual"]].forEach(function(pair){
        ((state.studio||{})[pair[0]]||[]).forEach(function(it){
          if(it.title.toLowerCase().indexOf(q)>=0)
            hits.push({kind:"studio",mode:pair[1],id:it.id,title:it.title,snippet:null});
        });
      });
      state.tasks.forEach(function(t){
        if(t.title.toLowerCase().indexOf(q)>=0)
          hits.push({kind:"task",id:t.id,title:t.title,snippet:null});
      });
      hits=hits.slice(0,10);
      ok(hits.length+" hasil ditemukan untuk '"+p.query+"'",null,{hits:hits});
    }
  }
  else if(a==="summarize_thread"||a==="read_transcript"){
    var rt2=lumaActThread(state,p,true);
    if(!rt2.item)result=lumaActResolveFail(requestId,rt2,"Thread",p.threadName);
    else if(a==="read_transcript"){
      var cards=(rt2.item.messages||[]).filter(function(m){return m.transcript;});
      if(!cards.length)
        fail("not_found","Thread '"+rt2.item.title+"' belum punya transkrip panggilan.");
      else{
        var turns=[];
        cards.forEach(function(m){(m.transcript.turns||[]).forEach(function(t){
          turns.push({speaker:t.speaker,text:t.text,atSec:t.atSec});});});
        ok(turns.length+" giliran transkrip dari thread '"+rt2.item.title+"'",
          rt2.item.id,{turns:turns.slice(-60)});
      }
    }else{
      var msgs=rt2.item.messages||[];
      var userCount=msgs.filter(function(m){return m.role==="user";}).length;
      var subTotal=0,subDone=0;
      msgs.forEach(function(m){(m.subtasks||[]).forEach(function(s){
        subTotal++;if(s.status==="selesai")subDone++;});});
      var last=msgs.length?(msgs[msgs.length-1].text||"transkrip panggilan"):"";
      var summary=msgs.length===0
        ?"Thread '"+rt2.item.title+"' masih kosong."
        :"Ringkasan '"+rt2.item.title+"': "+msgs.length+" entri ("+userCount+
         " pesan Anda, "+subDone+"/"+subTotal+" subtugas selesai). Terakhir: "+
         last.slice(0,120);
      ok(summary,rt2.item.id,{messageCount:msgs.length,userCount:userCount,
        subtasksDone:subDone,subtasksTotal:subTotal});
    }
  }
  else if(a==="create_thread"){
    var space1=resolveSpace(true);
    if(space1){
      var group1=null;
      if(p.groupId||p.groupName){group1=resolveGroup(space1);if(!group1&&result)space1=null;}
      if(space1){
        var nt={id:uid("th"),spaceId:space1.id,groupId:group1?group1.id:null,
          title:lumaActStr(p.title,80)||"Percakapan baru",pinned:false,
          updatedAt:now,messages:[],rev:0,_fieldRev:{}};
        if(p.firstMessage)
          nt.messages.push({id:uid("m"),role:"luma",ts:now,
            text:String(p.firstMessage).slice(0,4000)});
        state.threads.unshift(nt);
        var openIt=p.open!=null?!!p.open:true; /* created thread opens so user sees it */
        if(openIt){
          state.prefs.activeThreadId=nt.id;
          state.prefs.activeSpaceId=space1.id;
          state.prefs.view="chat";
        }
        ok("Thread '"+nt.title+"' dibuat"+
          (group1?" di grup '"+group1.name+"'":"")+".",nt.id);
      }
    }
  }
  else if(a==="rename_thread"||a==="pin_thread"||a==="unpin_thread"||
          a==="reply_thread"||a==="delete_thread"||a==="move_thread"){
    var rt3=lumaActThread(state,p,true);
    if(!rt3.item)result=lumaActResolveFail(requestId,rt3,"Thread",p.threadName);
    else{
      var th=rt3.item;
      if(a==="rename_thread"){
        var title=lumaActStr(p.title,80);
        if(!title)fail("invalid","Judul baru kosong.");
        else if(!conflict(th,["title"],"Thread '"+th.title+"'")){
          th.title=title;lumaActTouch(th,["title"],now);
          ok("Nama thread diubah jadi '"+title+"'.",th.id);
        }
      }else if(a==="pin_thread"||a==="unpin_thread"){
        var pinned=a==="unpin_thread"?false:(p.pinned!=null?!!p.pinned:true);
        if(!conflict(th,["pinned"],"Thread '"+th.title+"'")){
          th.pinned=pinned;lumaActTouch(th,["pinned"],now);
          ok(pinned?"Thread '"+th.title+"' disematkan."
            :"Sematan thread '"+th.title+"' dilepas.",th.id);
        }
      }else if(a==="reply_thread"){
        var text=lumaActStr(p.text||p.message||p.body||p.content,4000);
        if(!text)fail("invalid","Isi balasan kosong.");
        else if(!conflict(th,["messages"],"Thread '"+th.title+"'")){
          th.messages.push({id:uid("m"),role:"luma",ts:now,text:text});
          lumaActTouch(th,["messages"],now);
          ok("Balasan ditambahkan ke thread '"+th.title+"'.",th.id);
        }
      }else if(a==="delete_thread"){
        if(!conflict(th,["deleted","title"],"Thread '"+th.title+"'")){
          var delTitle=th.title,delId=th.id;
          state.threads=state.threads.filter(function(t){return t.id!==delId;});
          if(state.prefs.activeThreadId===delId){
            var rest=state.threads.filter(function(t){
              return t.spaceId===state.prefs.activeSpaceId;});
            state.prefs.activeThreadId=rest.length?rest[0].id:
              (state.threads[0]?state.threads[0].id:null);
          }
          ok("Thread '"+delTitle+"' dihapus.",delId);
        }
      }else if(a==="move_thread"){
        if(!conflict(th,["spaceId","groupId"],"Thread '"+th.title+"'")){
          var targetSpace=null,targetGroup=null,moveBad=false;
          var wantNoGroup=p.groupId===null||p.groupName===null||
            lumaActStr(p.groupName).toLowerCase()==="tanpa grup";
          if(p.spaceId||p.spaceName){
            var rsp=lumaActResolve(state.spaces,p.spaceId,p.spaceName);
            if(!rsp.item&&p.spaceName&&rsp.error==="not_found"){
              /* Categorize into a new space in one action. */
              targetSpace={id:uid("sp"),name:lumaActStr(p.spaceName,60),
                rev:0,_fieldRev:{}};
              state.spaces.push(targetSpace);
            }
            else if(!rsp.item){result=lumaActResolveFail(requestId,rsp,"Space",p.spaceName);moveBad=true;}
            else targetSpace=rsp.item;
          }
          if(!moveBad&&(p.groupId||(p.groupName&&!wantNoGroup))){
            var pool2=targetSpace?state.groups.filter(function(g){
              return g.spaceId===targetSpace.id;}):state.groups;
            var rgr=lumaActResolve(pool2,p.groupId,p.groupName);
            if(!rgr.item&&p.groupName&&rgr.error==="not_found"){
              /* Categorize into a new group in one action (brain emits
                 a single action; Pi need not create_group first). */
              var hostSpace=targetSpace||state.spaces.filter(function(s){
                return s.id===th.spaceId;})[0]||state.spaces[0];
              targetGroup={id:uid("gr"),spaceId:hostSpace.id,
                name:lumaActStr(p.groupName,60),rev:0,_fieldRev:{}};
              state.groups.push(targetGroup);
              if(!targetSpace)targetSpace=hostSpace;
            }
            else if(!rgr.item){result=lumaActResolveFail(requestId,rgr,"Grup",p.groupName);moveBad=true;}
            else{
              targetGroup=rgr.item;
              if(!targetSpace)
                targetSpace=state.spaces.filter(function(s){
                  return s.id===targetGroup.spaceId;})[0]||null;
            }
          }
          if(!moveBad){
            if(targetSpace)th.spaceId=targetSpace.id;
            if(wantNoGroup)th.groupId=null;
            else if(targetGroup)th.groupId=targetGroup.id;
            else if(targetSpace&&th.groupId){
              var stillValid=state.groups.some(function(g){
                return g.id===th.groupId&&g.spaceId===th.spaceId;});
              if(!stillValid)th.groupId=null;
            }
            lumaActTouch(th,["spaceId","groupId"],now);
            var destGroup=state.groups.filter(function(g){
              return g.id===th.groupId;})[0];
            var destSpace=state.spaces.filter(function(s){
              return s.id===th.spaceId;})[0];
            ok("Thread '"+th.title+"' dipindahkan ke "+
              (destGroup?"grup '"+destGroup.name+"'":"Tanpa grup")+
              (destSpace?" di space '"+destSpace.name+"'":"")+".",th.id);
          }
        }
      }
    }
  }
  else if(a==="create_group"||a==="rename_group"||a==="delete_group"){
    if(a==="create_group"){
      var gname=lumaActStr(p.name,60);
      var gspace=resolveSpace(true);
      if(!gname)fail("invalid","Nama grup kosong.");
      else if(gspace){
        var dup=state.groups.some(function(g){
          return g.spaceId===gspace.id&&
            g.name.toLowerCase()===gname.toLowerCase();});
        if(dup)fail("invalid","Grup '"+gname+"' sudah ada di space '"+gspace.name+"'.");
        else{
          var ng={id:uid("gr"),spaceId:gspace.id,name:gname,rev:0,_fieldRev:{}};
          state.groups.push(ng);
          ok("Grup '"+gname+"' dibuat di space '"+gspace.name+"'.",ng.id);
        }
      }
    }else{
      var rg2=lumaActResolve(state.groups,p.groupId,p.groupName);
      if(!rg2.item)result=lumaActResolveFail(requestId,rg2,"Grup",p.groupName);
      else if(a==="rename_group"){
        var gname2=lumaActStr(p.name,60);
        if(!gname2)fail("invalid","Nama grup baru kosong.");
        else if(!conflict(rg2.item,["name"],"Grup '"+rg2.item.name+"'")){
          rg2.item.name=gname2;lumaActTouch(rg2.item,["name"],now);
          ok("Nama grup diubah jadi '"+gname2+"'.",rg2.item.id);
        }
      }else{
        if(!conflict(rg2.item,["deleted","name"],"Grup '"+rg2.item.name+"'")){
          var gid=rg2.item.id,gname3=rg2.item.name;
          var moved=0;
          state.threads.forEach(function(t){
            if(t.groupId===gid){t.groupId=null;moved++;
              lumaActTouch(t,["groupId"],now);}});
          state.groups=state.groups.filter(function(g){return g.id!==gid;});
          ok("Grup '"+gname3+"' dihapus"+(moved?"; "+moved+
            " thread menjadi Tanpa grup":"")+".",gid);
        }
      }
    }
  }
  else if(a==="create_space"||a==="rename_space"||a==="delete_space"){
    if(a==="create_space"){
      var sname=lumaActStr(p.name,60);
      if(!sname)fail("invalid","Nama space kosong.");
      else if(state.spaces.some(function(s){
        return s.name.toLowerCase()===sname.toLowerCase();}))
        fail("invalid","Space '"+sname+"' sudah ada.");
      else{
        var ns={id:uid("sp"),name:sname,rev:0,_fieldRev:{}};
        state.spaces.push(ns);
        ok("Space '"+sname+"' dibuat.",ns.id);
      }
    }else{
      var rs2=lumaActResolve(state.spaces,p.spaceId,p.spaceName);
      if(!rs2.item)result=lumaActResolveFail(requestId,rs2,"Space",p.spaceName);
      else if(a==="rename_space"){
        var sname2=lumaActStr(p.name,60);
        if(!sname2)fail("invalid","Nama space baru kosong.");
        else if(!conflict(rs2.item,["name"],"Space '"+rs2.item.name+"'")){
          rs2.item.name=sname2;lumaActTouch(rs2.item,["name"],now);
          ok("Nama space diubah jadi '"+sname2+"'.",rs2.item.id);
        }
      }else{
        if(state.spaces.length<=1)
          fail("invalid","Space terakhir tidak bisa dihapus.");
        else if(!conflict(rs2.item,["deleted","name"],"Space '"+rs2.item.name+"'")){
          var sid=rs2.item.id,sname3=rs2.item.name;
          var other=state.spaces.filter(function(s){return s.id!==sid;})[0];
          var movedTh=0;
          state.threads.forEach(function(t){
            if(t.spaceId===sid){t.spaceId=other.id;t.groupId=null;movedTh++;
              lumaActTouch(t,["spaceId","groupId"],now);}});
          state.groups=state.groups.filter(function(g){return g.spaceId!==sid;});
          state.spaces=state.spaces.filter(function(s){return s.id!==sid;});
          if(state.prefs.activeSpaceId===sid)state.prefs.activeSpaceId=other.id;
          ok("Space '"+sname3+"' dihapus; "+movedTh+
            " thread dipindahkan ke '"+other.name+"'.",sid);
        }
      }
    }
  }
  else if(a==="create_task"||a==="update_task"||a==="cancel_task"){
    if(a==="create_task"){
      var ttitle=lumaActStr(p.title,120);
      if(!ttitle)fail("invalid","Judul tugas kosong.");
      else{
        var rawSteps=Array.isArray(p.steps)?p.steps:[];
        var steps=rawSteps.slice(0,12).map(function(s){
          if(typeof s==="string")
            return{id:uid("st"),title:s.slice(0,120),status:"menunggu",
              detail:"",progress:0,preview:""};
          return{id:uid("st"),title:lumaActStr(s&&s.title,120)||"Langkah",
            status:"menunggu",detail:lumaActStr(s&&s.detail,300),
            progress:0,preview:""};
        });
        if(!steps.length)steps=[{id:uid("st"),title:ttitle,status:"menunggu",
          detail:"",progress:0,preview:""}];
        var ntask={id:uid("task"),title:ttitle,createdAt:now,steps:steps,
          rev:0,_fieldRev:{}};
        state.tasks.unshift(ntask);
        ok("Tugas '"+ttitle+"' dibuat dengan "+steps.length+" langkah.",ntask.id);
      }
    }else{
      var rtask=lumaActResolve(state.tasks,p.taskId,p.taskTitle,"title");
      if(!rtask.item)result=lumaActResolveFail(requestId,rtask,"Tugas",p.taskTitle);
      else if(!conflict(rtask.item,["steps"],"Tugas '"+rtask.item.title+"'")){
        var task=rtask.item;
        if(a==="cancel_task"){
          var ncan=0;
          task.steps.forEach(function(s){
            if(s.status==="menunggu"||s.status==="berjalan"){
              s.status="dihentikan";ncan++;}});
          lumaActTouch(task,["steps"],now);
          ok("Tugas '"+task.title+"' dibatalkan ("+ncan+" langkah dihentikan).",
            task.id);
        }else{
          var valid={menunggu:1,berjalan:1,selesai:1,gagal:1,dihentikan:1};
          var status=lumaActStr(p.status);
          if(status&&!valid[status])
            fail("invalid","Status tugas '"+status+"' tidak dikenal.");
          else{
            var idx=typeof p.stepIndex==="number"?p.stepIndex:null;
            var targets=[];
            if(idx!=null){
              if(idx<0||idx>=task.steps.length)
                fail("invalid","Indeks langkah di luar jangkauan.");
              else targets=[task.steps[idx]];
            }else{
              var firstOpen=task.steps.filter(function(s){
                return s.status==="menunggu"||s.status==="berjalan";})[0];
              targets=firstOpen?[firstOpen]:task.steps.slice();
            }
            if(!result){
              targets.forEach(function(s){
                if(status)s.status=status;
                if(typeof p.progress==="number")
                  s.progress=Math.max(0,Math.min(100,Math.round(p.progress)));
                if(status==="selesai")s.progress=100;
                if(p.detail)s.detail=lumaActStr(p.detail,300);
              });
              lumaActTouch(task,["steps"],now);
              ok("Tugas '"+task.title+"' diperbarui"+
                (status?" (status "+status+")":"")+".",task.id);
            }
          }
        }
      }
    }
  }
  else if(a==="create_studio_doc"||a==="create_studio_item"||
          a==="edit_studio_doc"||a==="edit_studio_item"){
    var kind=lumaActStudioKind(a,p);
    var list=lumaActStudioList(state,kind);
    if(a==="create_studio_doc"||a==="create_studio_item"){
      var stitle=lumaActStr(p.title,120);
      if(!stitle)fail("invalid","Judul Studio kosong.");
      else{
        var body=String(p.body||"").slice(0,8000);
        var item;
        if(kind==="slides"){
          var slideParts=body.split(/\n{2,}/).filter(function(s){return s.trim();});
          item={id:uid("deck"),title:stitle,rev:0,_fieldRev:{},annotations:[],
            slides:(slideParts.length?slideParts:[stitle]).slice(0,12).map(
              function(part,i){
                var lines=part.split("\n");
                return{id:uid("sl"),title:(lines[0]||("Slide "+(i+1))).slice(0,80),
                  body:lines.slice(1).join("\n").trim(),notes:""};})};
        }else if(kind==="visual"){
          item={id:uid("vis"),title:stitle,body:body,variant:"Wide 16:9",
            layout:"Card",annotations:[],rev:0,_fieldRev:{}};
        }else{
          item={id:uid("doc"),title:stitle,sections:lumaActDocSections(body,uid),
            annotations:[],rev:0,_fieldRev:{}};
        }
        list.unshift(item);
        ok((kind==="doc"?"Dokumen":kind==="slides"?"Presentasi":"Visual")+
          " '"+stitle+"' dibuat di Studio.",item.id);
      }
    }else{
      var patch=(p.patch&&typeof p.patch==="object")?p.patch:p;
      /* Resolve by itemId, else itemTitle, else top-level title when
         a separate patch carries the new title. A flat title is the
         new title, never the lookup key. */
      var lookupTitle=p.itemTitle||(p.patch?p.title:null);
      var ritem=lumaActResolve(list,p.itemId||patch.itemId,lookupTitle,"title");
      if(!ritem.item)
        result=lumaActResolveFail(requestId,ritem,"Item Studio",p.itemTitle||p.title);
      else if(!conflict(ritem.item,["title","body"],
          "Item Studio '"+ritem.item.title+"'")){
        var it=ritem.item;
        if(patch.title&&lumaActStr(patch.title,120))
          it.title=lumaActStr(patch.title,120);
        if(typeof patch.body==="string"){
          var nbody=patch.body.slice(0,8000);
          if(kind==="doc")it.sections=lumaActDocSections(nbody,uid);
          else if(kind==="slides"){
            if(it.slides&&it.slides[0])it.slides[0].body=nbody;
          }else it.body=nbody;
        }
        lumaActTouch(it,["title","body"],now);
        ok("Item Studio '"+it.title+"' diperbarui.",it.id);
      }
    }
  }
  else if(a==="open_thread"||a==="open_space"||a==="open_group"||
          a==="open_view"){
    if(!state.prefs)state.prefs={};
    if(a==="open_thread"){
      var rnav=lumaActThread(state,p,false);
      if(!rnav.item)result=lumaActResolveFail(requestId,rnav,"Thread",p.threadName);
      else{
        state.prefs.activeThreadId=rnav.item.id;
        if(rnav.item.spaceId)state.prefs.activeSpaceId=rnav.item.spaceId;
        state.prefs.view="chat";
        ok("Thread '"+rnav.item.title+"' dibuka.",rnav.item.id,
          {view:"chat",threadId:rnav.item.id,spaceId:rnav.item.spaceId,
           groupId:rnav.item.groupId||null});
      }
    }else if(a==="open_space"){
      var rns=lumaActResolve(state.spaces,p.spaceId,p.spaceName);
      if(!rns.item)result=lumaActResolveFail(requestId,rns,"Space",p.spaceName);
      else{
        state.prefs.activeSpaceId=rns.item.id;
        var curTh=state.threads.filter(function(t){
          return t.id===state.prefs.activeThreadId;})[0];
        if(!curTh||curTh.spaceId!==rns.item.id){
          var firstTh=state.threads.filter(function(t){
            return t.spaceId===rns.item.id;})[0];
          if(firstTh)state.prefs.activeThreadId=firstTh.id;
        }
        state.prefs.view="riwayat";
        ok("Space '"+rns.item.name+"' dibuka.",rns.item.id,
          {view:"riwayat",spaceId:rns.item.id});
      }
    }else if(a==="open_group"){
      var rng=lumaActResolve(state.groups,p.groupId,p.groupName);
      if(!rng.item)result=lumaActResolveFail(requestId,rng,"Grup",p.groupName);
      else{
        state.prefs.activeSpaceId=rng.item.spaceId;
        state.prefs.view="riwayat";
        ok("Grup '"+rng.item.name+"' dibuka.",rng.item.id,
          {view:"riwayat",spaceId:rng.item.spaceId,groupId:rng.item.id});
      }
    }else{
      var view=lumaActStr(p.view).toLowerCase();
      var labels={chat:"Chat",riwayat:"Riwayat",tugas:"Tugas",
        pengaturan:"Pengaturan",studio:"Studio"};
      if(!labels[view])
        fail("invalid","Tampilan '"+view+"' tidak dikenal. Pilihan: chat, riwayat, tugas, pengaturan, studio.");
      else{
        if(view!=="studio")state.prefs.view=view;
        ok("Tampilan "+labels[view]+" dibuka.",null,{view:view});
      }
    }
  }
  else if(a==="reorganize_workspace"){
    var ops=Array.isArray(p.ops)?p.ops:[];
    if(!ops.length)fail("invalid","Daftar operasi reorganisasi kosong.");
    else{
      var summaries=[],allOk=true,firstEntity=null;
      for(var i=0;i<ops.length;i++){
        var sub=ops[i]||{};
        var subAct={action:sub.action,
          requestId:sub.requestId||(requestId+"-op"+(i+1)),
          actor:act.actor,params:sub.params||sub,baseRevision:sub.baseRevision};
        if(subAct.params===sub){
          var clean={};
          Object.keys(sub).forEach(function(k){
            if(k!=="action"&&k!=="requestId"&&k!=="actor"&&k!=="baseRevision")
              clean[k]=sub[k];});
          subAct.params=clean;
        }
        var out=lumaActExecute(state,subAct,
          {now:now,uid:uid,confirmed:env.confirmed});
        summaries.push(out.result.summary);
        if(!out.result.ok)allOk=false;
        if(!firstEntity&&out.result.entityId)firstEntity=out.result.entityId;
      }
      if(allOk)ok(ops.length+" perubahan workspace diterapkan: "+
        summaries.join(" "),firstEntity,{ops:summaries});
      else fail("invalid","Sebagian operasi gagal: "+summaries.join(" "));
    }
  }
  else{
    fail("invalid","Aksi '"+a+"' tidak dikenal.");
  }

  if(!result)fail("invalid","Aksi tidak bisa dijalankan.");
  lumaActRecord(state,result);
  return{result:result,tier:tierInfo.tier,impact:tierInfo.impact,
    undo:(result.ok&&undo)?{before:undo,after:lumaActSnapshot(state)}:null};
}
`;

export const LUMA_ACTION_NAMES = [
  "create_thread",
  "rename_thread",
  "pin_thread",
  "unpin_thread",
  "move_thread",
  "reply_thread",
  "delete_thread",
  "create_group",
  "rename_group",
  "delete_group",
  "create_space",
  "rename_space",
  "delete_space",
  "reorganize_workspace",
  "create_task",
  "update_task",
  "cancel_task",
  "create_studio_doc",
  "edit_studio_doc",
  "create_studio_item",
  "edit_studio_item",
  "search_workspace",
  "summarize_thread",
  "read_transcript",
  "open_thread",
  "open_space",
  "open_group",
  "open_view",
  "spawn_agent",
] as const;
