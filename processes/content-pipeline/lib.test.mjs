// node --test processes/content-pipeline/lib.test.mjs (no network)
import test from "node:test";
import assert from "node:assert/strict";
import { artifacts, autoNext, backStage, commentJob, deadJob, humanComments, resourceGate, stageOf, transition } from "./lib.mjs";

test("stageOf: custom status of the list", () => {
  assert.equal(stageOf({ custom_status: { name: "Video" } }), "Video");
  assert.equal(stageOf({ custom_status: { name: "Publikované" } }), null);
  assert.equal(stageOf({ custom_status: null }), null);
});

test("transition", () => {
  assert.equal(transition(null, "Nápad").kind, "first");
  assert.equal(transition(null, "Video", { video: true }).kind, "first");
  assert.deepEqual(transition(null, "Video", { script: true }), { kind: "job", job: "VIDEO_JOB" });
  assert.equal(transition(null, "Video", {}).kind, "script_then_video");
  assert.equal(transition(null, "Ozvučenie", {}).kind, "first");
  assert.equal(transition("Nápad", "Nápad").kind, "none");
  assert.deepEqual(transition("Nápad", "Video", { script: true }), { kind: "job", job: "VIDEO_JOB" });
  assert.equal(transition("Nápad", "Video", { script: false }).kind, "script_then_video");
  assert.deepEqual(transition("Video", "Ozvučenie", { video: true }), { kind: "job", job: "AUDIO_JOB" });
  assert.deepEqual(transition("Ozvučenie", "Hotové"), { kind: "job", job: "FINALIZE" });
  assert.equal(transition("Hotové", "Ozvučenie").kind, "return");
  assert.equal(transition("Video", "Nápad").kind, "return");
  assert.equal(transition("Nápad", "Ozvučenie", { script: true }).kind, "invalid");
});

test("commentJob", () => {
  assert.equal(commentJob("Nápad", "needs_review", { script: true }), "SCRIPT_REVISION");
  assert.equal(commentJob("Nápad", "failed", { script: false }), "SCRIPT_NEW");
  assert.equal(commentJob("Nápad", null, { script: false }), "SCRIPT_NEW"); // old idea without a script
  assert.equal(commentJob("Nápad", "running", { script: true }), null);
  assert.equal(commentJob("Nápad", "queued", { script: false }), null);
  assert.equal(commentJob("Video", "needs_review"), "VIDEO_REVISION");
  assert.equal(commentJob("Video", "running"), null);
  assert.equal(commentJob("Ozvučenie", null), "AUDIO_REVISION");
  assert.equal(commentJob("Hotové"), "REPLY");
});

test("artifacts", () => {
  assert.deepEqual(artifacts([{ file_name: "x_script-v2.json" }, { file_name: "IMP-1_video-v1.mp4" }]), { script: true, video: true, final: false });
});

test("humanComments: own token ignored, other agents and users kept, cursor", () => {
  const items = [
    { id: "1", kind: "comment", body: "a", actor_type: "user" },
    { id: "2", kind: "comment", body: "b", actor_type: "agent", agent_name: "Socials" },
    { id: "3", kind: "status_changed", body: null, actor_type: "user" },
    { id: "4", kind: "comment", body: "c", actor_type: "agent", agent_name: "Claude (OAuth)" },
    { id: "5", kind: "comment", body: null, actor_type: "user", deleted_at: "x" },
  ];
  assert.deepEqual(humanComments(items, { ownAgentNames: ["Socials"] }).map((e) => e.id), ["1", "4"]);
  assert.deepEqual(humanComments(items, { ownAgentNames: ["Socials"], afterId: "1" }).map((e) => e.id), ["4"]);
  assert.deepEqual(humanComments(items, { ownAgentNames: ["Socials"], afterId: "zz" }), []);
});

test("resourceGate", () => {
  assert.equal(resourceGate({ diskFreeGb: 23, memAvailableMb: 5000, swapFreeMb: 3800 }).ok, true);
  assert.equal(resourceGate({ diskFreeGb: 1.9, memAvailableMb: 5000, swapFreeMb: 3800 }).code, "E_DISK");
  assert.equal(resourceGate({ diskFreeGb: 20, memAvailableMb: 2500, swapFreeMb: 3800 }).code, "E_RAM");
});

test("foolproof: no audio without a video, no publishing without a final", () => {
  assert.equal(transition("Video", "Ozvučenie", { script: true }).kind, "no_video");
  assert.deepEqual(transition("Video", "Ozvučenie", { script: true, video: true }), { kind: "job", job: "AUDIO_JOB" });
  assert.equal(backStage({ script: true }), "Video");
  assert.equal(backStage({ script: true, video: true }), "Ozvučenie");
  assert.equal(backStage({ script: true, video: true, final: true }), null);
  assert.equal(backStage({}), "Nápad");
});

test("automatic production moves a card on only when its step is done", () => {
  assert.equal(autoNext({ cur: "Nápad", stage: "Nápad", canPick: true }), "Video");
  assert.equal(autoNext({ cur: "Nápad", stage: "Nápad", canPick: false }), null);
  assert.equal(autoNext({ cur: "Nápad", stage: "Nápad", has: { script: true }, canPick: true }), null);
  assert.equal(autoNext({ cur: "Video", stage: "Video", has: { script: true }, runStatus: "needs_review" }), null); // script done, no video yet
  assert.equal(autoNext({ cur: "Video", stage: "Video", has: { video: true }, runStatus: "running" }), null);
  assert.equal(autoNext({ cur: "Video", stage: "Video", has: { video: true }, runStatus: "needs_review" }), "Ozvučenie");
  assert.equal(autoNext({ cur: "Ozvučenie", stage: "Ozvučenie", has: { video: true, final: true }, runStatus: "needs_review" }), "Hotové");
  assert.equal(autoNext({ cur: "Video", stage: "Nápad", has: { video: true }, runStatus: "needs_review" }), null);
});

test("deadJob: a job whose process died is repeated once, then fails", () => {
  const job = { kind: "VIDEO_JOB", started_at: "2026-12-08T18:45:02Z" };
  const base = { job, runStatus: "running", ageMin: 30, staleMin: 150 };
  assert.equal(deadJob(base), null); // still running
  assert.equal(deadJob({ ...base, run: { startedAt: "x", ok: false } }), null); // no finishedAt yet
  assert.equal(deadJob({ ...base, run: { finishedAt: "x", ok: true } }), null);
  assert.equal(deadJob({ ...base, ageMin: 999, runStatus: "needs_review" }), null);
  assert.equal(deadJob({ ...base, ageMin: 999, job: { ...job, done: "x" } }), null);
  const run = { finishedAt: "x", ok: false, error: { kind: "timeout" } };
  assert.deepEqual(deadJob({ ...base, run }), { action: "retry", why: "prekročilo časový limit" });
  assert.equal(deadJob({ ...base, run, retried: true }).action, "fail");
  assert.equal(deadJob({ ...base, ageMin: 999 }).action, "retry"); // no log found, stale
  assert.equal(deadJob({ ...base, run, job: { ...job, kind: "VIDEO_REVISION" } }).action, "fail");
  assert.equal(deadJob({ ...base, run, job: { ...job, kind: "AUDIO_JOB" } }).action, "fail");
});
