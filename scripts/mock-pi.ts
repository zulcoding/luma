/**
 * Mock Pi for local smoke/tests (AGENT_RUNNER=mock). Speaks the same
 * JSONL RPC shape as `pi --mode rpc`: prompt in, message_end /
 * agent_end events out. NOT for production.
 *
 * Behavior by prompt content:
 * - contains "LAMA": runs long (Stop/timeout tests), spawns a child
 *   sleep in the same process group to prove group kill.
 * - contains "AKSI": emits a luma-action block, ends turn, waits for
 *   the action-result follow-up prompt, then finishes.
 * - otherwise: writes hasil.md in cwd and finishes immediately.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

function emit(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function assistant(text: string) {
  emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
  emit({
    type: "agent_end",
    messages: [{ role: "assistant", content: [{ type: "text", text }] }],
  });
}

let stage = 0;
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    let msg: { type?: string; message?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type !== "prompt") continue;
    const text = msg.message ?? "";
    emit({ type: "response", command: "prompt", success: true });
    if (stage === 1) {
      stage = 2;
      writeFileSync("hasil.md", "# Hasil mock\nAksi selesai.\n");
      assistant(`Selesai. Hasil aksi diterima: ${text.slice(0, 120)}`);
      setTimeout(() => process.exit(0), 50);
    } else if (text.includes("LAMA")) {
      spawn("sleep", ["120"], { stdio: "ignore" }); // same process group
      emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Mulai tugas lama..." }],
        },
      });
      // Never finishes on its own; Stop must kill the group.
      setInterval(() => {}, 1000);
    } else if (text.includes("AKSI-MATI")) {
      // Emits an action then dies while it is pending (slot-leak test).
      assistant(
        "Saya cari dulu.\n```luma-action {\"action\":\"search_workspace\",\"requestId\":\"mock-req-mati\",\"actor\":\"pi\",\"params\":{\"query\":\"x\"}} ```",
      );
      setTimeout(() => process.exit(3), 50);
    } else if (text.includes("AKSI")) {
      stage = 1;
      assistant(
        "Saya cari dulu di workspace.\n```luma-action {\"action\":\"search_workspace\",\"requestId\":\"mock-req-1\",\"actor\":\"pi\",\"params\":{\"query\":\"liburan\"}} ```",
      );
    } else {
      writeFileSync("hasil.md", "# Hasil mock\nTugas selesai.\n");
      assistant("Tugas mock selesai. File hasil.md dibuat.");
      setTimeout(() => process.exit(0), 50);
    }
  }
});
