// content-pipeline: the production poller of the IMPOFAI content system (navrh.md §1, §4). No claude -p.
// Every 5 min it reads the board "Obsah" (config kanban_list) whose custom statuses are the stages
// Nápad → Video → Ozvučenie → Hotové (Marek 2026-11-23: Nápad and Scenár merged, the idea carries its script). Per task:
//   - Nápad with agent run "queued" and no script (queued by content-napady): SCRIPT_NEW, one script at a time
//   - a person moved the card one column forward: VIDEO_JOB (Video, needs the script), AUDIO_JOB (Ozvučenie),
//     FINALIZE (Hotové: checks the final, sets previewUrl and the label ready-for-posting that Socials publishes);
//     back = RETURN (no job); a jump over columns is moved back with a comment (E_STAGE)
//   - new human comments: SCRIPT_NEW / SCRIPT_REVISION (Nápad), VIDEO_REVISION, AUDIO_REVISION, one reply in Hotové
// Jobs run as separate runner processes (content-scenare, content-video, content-audio) started with spawnProcess;
// heavy ones wait in agent run "queued" until their process is enabled, ffmpeg with libx264 is installed and
// disk/RAM are above the thresholds. Every blocker is commented once, not every tick.
// State: /home/marek/impofai-content/state/pipeline/<KEY>.json. All writes go through CONTENT_PM_TOKEN as agent
// "Socials", so the poller never mistakes its own comments for a human's.
// RUN_DRY=1: reads only, decisions are printed, nothing is written or spawned.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hasSecret, pmTool } from "../../runner/pm.mjs";
import { spawnProcess } from "../../runner/spawn.mjs";
import { isDry, readJson, ROOT, writeJson } from "../_lib/zdroje.mjs";
import { artifacts, autoNext, backStage, commentJob, deadJob, humanComments, LEGACY_STAGE, resourceGate, stageOf, STAGES, transition } from "./lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dry = isDry();
const nowIso = new Date().toISOString();
const cfg = readJson(path.join(ROOT, "config", "content.json"), {});
const tokenEnv = cfg.token_env || "CONTENT_PM_TOKEN";
const STATE_DIR = path.join(ROOT, "state", "pipeline");
const JOB_STALE_MIN = 150; // a job without news for this long is considered dead (video timeout is 120 min + 15 min upload)
const HEAVY = new Set(["VIDEO_JOB", "VIDEO_REVISION", "AUDIO_JOB", "AUDIO_REVISION"]);
if (!hasSecret(tokenEnv)) throw new Error(`${tokenEnv} chýba v ~/.aios-runner/secrets.env`);

const log = [];
const pm = (name, args) => pmTool(name, args, { tokenEnv });
const me = (await pm("pm_get_current_identity", {})).token?.name ?? "Socials";

// ---------- environment checks ----------
function processReady(name) {
  const f = path.join(HERE, "..", name, "process.json");
  if (!fs.existsSync(f)) return { ok: false, why: `proces ${name} ešte neexistuje` };
  return JSON.parse(fs.readFileSync(f, "utf8")).enabled === false ? { ok: false, why: `proces ${name} je vypnutý` } : { ok: true };
}
function ffmpegReady() {
  for (const bin of [path.join(os.homedir(), ".local/bin/ffmpeg"), "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
    if (!fs.existsSync(bin)) continue;
    try {
      const enc = execFileSync(bin, ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 20_000 });
      if (/\blibx264\b/.test(enc) && /\baac\b/.test(enc)) return { ok: true, bin };
      return { ok: false, why: `${bin} nevie H.264/AAC` };
    } catch {}
  }
  return { ok: false, why: "ffmpeg s H.264 (libx264) nie je nainštalovaný" };
}
function resources() {
  const st = fs.statfsSync("/");
  const mem = Object.fromEntries(fs.readFileSync("/proc/meminfo", "utf8").split("\n").filter(Boolean).map((l) => [l.split(":")[0], Number(l.split(/\s+/)[1])]));
  return resourceGate({ diskFreeGb: (st.bavail * st.bsize) / 1e9, memAvailableMb: Math.round(mem.MemAvailable / 1024), swapFreeMb: Math.round(mem.SwapFree / 1024) });
}
function gate(job, key) {
  const proc = { VIDEO_JOB: "content-video", VIDEO_REVISION: "content-video", AUDIO_JOB: "content-audio", AUDIO_REVISION: "content-audio" }[job];
  const checks = [processReady(proc)];
  checks.push(ffmpegReady());
  const failed = checks.find((c) => !c.ok);
  if (failed) return { ok: false, code: "E_TOOL", why: failed.why };
  // one heavy job at a time on the whole server (render + Chrome in Docker); the others wait in the queue
  const other = heavyRunning();
  if (other) return { ok: false, code: "E_BUSY", why: `beží iný ťažký job (${other}), toto video je v poradí` };
  const first = tasks.find((x) => x.key !== key && expressInWork(x));
  if (first && !isExpress(tasks.find((x) => x.key === key))) return { ok: false, code: "E_BUSY", why: `prednosť má urgentné video (${first.key}), toto video je v poradí` };
  const r = resources();
  return r.ok ? { ok: true, proc } : r;
}
function runningOf(kinds) {
  if (!fs.existsSync(STATE_DIR)) return null;
  for (const f of fs.readdirSync(STATE_DIR)) {
    const st = readJson(path.join(STATE_DIR, f), null);
    if (st?.job && kinds.has(st.job.kind) && !st.job.done && Date.now() - Date.parse(st.job.started_at) < JOB_STALE_MIN * 60_000) return st.key;
  }
  return null;
}
const heavyRunning = () => runningOf(HEAVY);
/** The runner log of a heavy job (newest run of its process for this card since the job started), or null. */
function runOf(key, job) {
  const dir = path.join(os.homedir(), ".aios-runner", "runs", /AUDIO/.test(job.kind) ? "content-audio" : "content-video");
  if (!fs.existsSync(dir)) return null;
  for (const d of fs.readdirSync(dir).sort().reverse()) {
    const run = readJson(path.join(dir, d, "run.json"), null);
    if (!run?.startedAt) continue;
    if (Date.parse(run.startedAt) < Date.parse(job.started_at)) return null;
    if (readJson(path.join(dir, d, "input.json"), {}).task === key) return run;
  }
  return null;
}

// ---------- helpers ----------
const stateFile = (key) => path.join(STATE_DIR, `${key}.json`);
async function comment(task, st, sig, body) {
  if (st.notified?.[sig]) return; // the same blocker is commented once
  log.push(`${task}: comment ${sig}`);
  if (!dry) await pm("pm_add_task_comment", { task, body });
  (st.notified ??= {})[sig] = nowIso;
}
async function agentRun(task, status) {
  if (!dry) await pm("pm_update_agent_run", { task, agent_run_status: status });
}
function jobBusy(st) {
  return st.job && Date.now() - Date.parse(st.job.started_at) < JOB_STALE_MIN * 60_000 && !st.job.done;
}
const READY_LABEL = "ready-for-posting"; // Socials contract: IN_REVIEW (= Hotové) + this label
const SCRIPT_JOBS = new Set(["SCRIPT_NEW", "SCRIPT_REVISION"]);
const SCRIPT_NEW_PER_TICK = 3; // scripts a person asked for (comment)
let scriptNewStarted = 0;
let autoScriptStarted = false; // queued scripts of new ideas: one at a time (process lock waits max 30 min)
async function moveTo(task, stage) {
  log.push(`${task}: -> ${stage}`);
  if (!dry) await pm("pm_update_task_status", { task, custom_status: stage });
}
function start(task, st, job, input) {
  const proc = SCRIPT_JOBS.has(job) ? "content-scenare" : gate(job, task).proc;
  log.push(`${task}: spawn ${proc} (${job})`);
  if (!dry) spawnProcess(proc, input, { label: `${job.toLowerCase()}-${task}` });
  st.job = { kind: job, started_at: nowIso, input_comment_ids: input.comments?.map((c) => c.id) ?? [] };
}

/** After FINALIZE: the render work files of the project go (Marek 2026-11-27, disk). Kept: final.mp4, cover, script, tts,
 * index.html, assets. output/ holds drafts, snapshots and Docker work dirs owned by root, so it is removed in a container. */
function cleanRender(key) {
  const reels = path.join(ROOT, "reels");
  for (const d of fs.existsSync(reels) ? fs.readdirSync(reels) : []) {
    if (!(d.endsWith(`-${key}`) || d.includes(`-${key}-`))) continue;
    const out = path.join(reels, d, "output");
    if (!fs.existsSync(out) || !fs.existsSync(path.join(reels, d, "final.mp4"))) continue;
    try {
      execFileSync("docker", ["run", "--rm", "-v", `${path.join(reels, d)}:/p`, "alpine:3", "rm", "-rf", "/p/output"], { timeout: 120_000 });
      log.push(`${key}: cleaned ${d}/output`);
    } catch (e) {
      log.push(`${key}: clean ${d} failed: ${String(e.message).slice(0, 120)}`);
    }
  }
}

/** FINALIZE (no LLM): the newest <KEY>_result-vN.json must point at an existing <KEY>_final-vN.mp4 without problems. */
async function finalize(key) {
  const t = await pm("pm_get_task", { task: key });
  const att = t.attachments ?? [];
  const results = att.map((a) => ({ a, n: Number(a.file_name.match(new RegExp(`^${key}_result-v(\\d+)\\.json$`))?.[1] ?? 0) })).filter((x) => x.n).sort((x, y) => y.n - x.n);
  if (!results.length) return { ok: false, why: "chýba manifest <KEY>_result-vN.json (ozvučenie neprebehlo)." };
  const { a, n } = results[0];
  const r = await pm("pm_read_task_attachment", { attachment: a.id, max_chars: 20000 });
  let m;
  try {
    m = JSON.parse(r.content);
  } catch {
    return { ok: false, why: `manifest ${a.file_name} sa nedá prečítať.` };
  }
  const final = att.find((x) => x.id === m.finalAttachmentId);
  if (!final || final.file_name !== `${key}_final-v${n}.mp4`) return { ok: false, why: `manifest v${n} neukazuje na prílohu ${key}_final-v${n}.mp4.` };
  if (m.problems?.length) return { ok: false, why: `finál v${n} neprešiel kontrolou: ${m.problems.join("; ")}.` };
  if (!(m.durationSec >= 3 && m.durationSec <= 90) || final.size_bytes > 25 * 1024 * 1024) return { ok: false, why: `finál v${n}: dĺžka ${m.durationSec} s alebo veľkosť mimo limitov.` };
  return { ok: true, id: final.id, name: final.file_name, duration: m.durationSec, url: `https://kapsa.impofai.com/api/v1/attachments/${final.id}/download` };
}

// ---------- automatic production (Socials → Obsah → "Automatická výroba videí", Marek 2026-11-30) ----------
// On: every idea created after the switch went on is moved on by the pipeline itself: Nápad → Video (script + video)
// → Ozvučenie (voice) → Hotové (FINALIZE) → Naplánované (the Socials planner schedules and posts it). One idea is
// produced at a time. Off (default) or older ideas: a person moves the cards.
let auto = { on: false, since: null };
try {
  // the Obsah-only token no longer gets the Socials tools (KAPSA cb13b86): the switch is read with the full token (Marek 2026-12-09)
  const a = await pmTool("pm_get_content_automation", { response_format: "json" }, { tokenEnv: "PM_ACTIONS_TOKEN" });
  auto = { on: a?.auto_produce === true, since: a?.auto_produce_since ?? null };
} catch (e) {
  log.push(`automation switch unreadable: ${String(e.message).slice(0, 100)}`);
}
const isAutoCard = (t) => auto.on && !!auto.since && Date.parse(t.created_at) >= Date.parse(auto.since);
// express card (Marek 2026-12-15, Skydive): priority "urgent" = its video and audio go before all others and, once a
// person put it into Video, it moves on by itself up to Naplánované
const isExpress = (t) => t?.priority === "urgent";
const expressInWork = (t) => isExpress(t) && ["Video", "Ozvučenie"].includes(stageOf(t)) && t.agent_run_status !== "failed";
const movesItself = (t) => isAutoCard(t) || isExpress(t);
let autoPicked = false;
async function autoMove(task, stage, why) {
  try {
    await moveTo(task, stage);
    if (!dry) await pm("pm_add_task_comment", { task, body: `**Automatická výroba:** ${why} → ${stage}.` });
    return true;
  } catch (e) {
    log.push(`${task}: auto move to ${stage} refused: ${String(e.message).slice(0, 160)}`);
    return false;
  }
}

// ---------- main ----------
const tasks = [];
for (let offset = 0; ; ) {
  const page = await pm("pm_list_tasks", { task_list: cfg.kanban_list, custom_status: STAGES, limit: 100, offset });
  tasks.push(...(page.items ?? []));
  if (!page.has_more || !page.next_offset) break;
  offset = page.next_offset;
}
tasks.sort((a, b) => Number(isExpress(b)) - Number(isExpress(a))); // express first, the rest in board order
// foolproof: a card the pipeline knows that sits in Naplánované/Publikované without a final goes back where it belongs
const POST_STAGES = ["Naplánované", "Publikované"];
const posted = await pm("pm_list_tasks", { task_list: cfg.kanban_list, custom_status: POST_STAGES, limit: 100 });
for (const t of posted.items ?? []) {
  const st = readJson(stateFile(t.key), null);
  if (!st?.stage) continue; // never in the pipeline (older or manual cards)
  const has = artifacts((await pm("pm_get_task", { task: t.key })).attachments);
  const back = backStage(has);
  if (!back) continue;
  log.push(`${t.key}: ${t.custom_status?.name} without a final -> ${back}`);
  if (!dry) {
    await pm("pm_add_task_comment", { task: t.key, body: `**Karta nemôže byť v ${t.custom_status?.name}, finálne video ešte neexistuje.** Vrátená do ${back}${back === "Video" ? ", video sa spustí" : back === "Ozvučenie" ? ", ozvučenie sa spustí" : ""}. Publikuje sa až z Hotové → Naplánované s hotovým finálom.` });
    await pm("pm_update_task_status", { task: t.key, custom_status: back });
  }
  st.stage = back;
  st.job = null;
  st.pending = back === "Video" ? "VIDEO_JOB" : back === "Ozvučenie" ? "AUDIO_JOB" : null;
  if (back === "Video" && !has.script) st.needScript = true;
  if (!dry) {
    if (st.pending) await agentRun(t.key, "queued");
    writeJson(stateFile(t.key), st);
  }
}

// an automatic idea is in production while it sits in Video or Ozvučenie (one at a time)
const producing = () => tasks.some((x) => ["Video", "Ozvučenie"].includes(stageOf(x)) && isAutoCard(x) && x.agent_run_status !== "failed");
for (const t of tasks) {
  const key = t.key;
  const cur = stageOf(t);
  if (!cur) continue;
  const st = readJson(stateFile(key), { key, stage: null, cursor: null, notified: {}, job: null });
  if (st.stage && LEGACY_STAGE[st.stage]) st.stage = LEGACY_STAGE[st.stage]; // Scenár merged into Nápad (2026-11-23)
  if (st.stage && !STAGES.includes(st.stage)) st.stage = null; // state from the label era (before 2026-11-02) = first seen

  // finished jobs: the job process sets the agent run itself (needs_review / failed)
  if (st.job && !st.job.done && ["needs_review", "failed", null].includes(t.agent_run_status) && Date.now() - Date.parse(st.job.started_at) > 60_000) st.job.done = nowIso;

  // a heavy job that died without its after-step: a new video is repeated once, then the card shows the failure
  if (st.job?.done && t.agent_run_status === "needs_review") delete st.deadRetried;
  if (st.job && HEAVY.has(st.job.kind) && st.stage === cur) {
    const ageMin = (Date.now() - Date.parse(st.job.started_at)) / 60_000;
    const dead = deadJob({ job: st.job, runStatus: t.agent_run_status, run: ageMin > 2 ? runOf(key, st.job) : null, ageMin, staleMin: JOB_STALE_MIN, retried: !!st.deadRetried });
    if (dead) {
      log.push(`${key}: ${st.job.kind} dead (${dead.why}) -> ${dead.action}`);
      const what = /VIDEO/.test(st.job.kind) ? "Video" : "Ozvučenie";
      st.job.done = nowIso;
      if (dead.action === "retry") {
        st.deadRetried = true;
        st.pending = st.job.kind; // section 3 starts it when the server is free
        await comment(key, st, `DEAD:${st.job.started_at}`, `**Video sa nedokončilo:** ${dead.why}. Skúsim ho ešte raz, spustí sa samo.`);
        await agentRun(key, "queued");
        t.agent_run_status = "queued";
      } else {
        delete st.deadRetried;
        await comment(key, st, `DEAD:${st.job.started_at}`, `**${what} sa nepodarilo:** ${dead.why}. Napíš „skús znova“ do komentára a spustí sa znova.`);
        await agentRun(key, "failed");
        t.agent_run_status = "failed";
      }
    }
  }

  // comments (cursor first, so a first-seen task does not react to its history)
  const act = await pm("pm_list_task_activity", { task: key, kind: "comments", order: "asc", limit: 100 });
  const items = act.items ?? [];
  const lastId = items.length ? items[items.length - 1].id : null;
  if (st.cursor === null) st.cursor = lastId ?? "start";
  const fresh = humanComments(items, { ownAgentNames: [me], afterId: st.cursor === "start" ? null : st.cursor });

  // attachments only when needed (an idea in Nápad without news is skipped cheaply; ~50 ideas every 5 min)
  const quiet = cur === "Nápad" && st.stage === "Nápad" && !fresh.length && t.agent_run_status !== "queued" && !(st.job && !st.job.done) && !(isAutoCard(t) && !autoPicked && !producing());
  if (quiet) {
    st.updated_at = nowIso;
    if (!dry) writeJson(stateFile(key), st);
    continue;
  }
  const full = await pm("pm_get_task", { task: key });
  const has = artifacts(full.attachments);

  // 1. stage transition
  const tr = transition(st.stage, cur, has);
  if (tr.kind === "no_script") {
    const writing = t.agent_run_status === "running" || t.agent_run_status === "queued";
    await comment(key, st, `E_SCRIPT:${nowIso.slice(0, 13)}`, writing
      ? "**Scenár sa ešte píše.** Karta je späť v Nápade, presuň ju do Video, keď bude scenár hotový."
      : "**Chýba scenár.** Karta je späť v Nápade. Napíš do karty komentár (napr. „scenár“) a scenár sa napíše; potom ju presuň do Video.");
    await moveTo(key, "Nápad");
  } else if (tr.kind === "no_video") {
    const making = st.pending === "VIDEO_JOB" || (jobBusy(st) && /VIDEO/.test(st.job.kind));
    await comment(key, st, `E_NOVIDEO:${nowIso.slice(0, 13)}`, making
      ? "**Video sa ešte robí.** Ozvučenie ide až po ňom, karta je späť vo Video. Keď bude video hotové, príde sem komentár a kartu presunieš ďalej."
      : "**Video ešte neexistuje.** Ozvučenie ide až po videu, karta je späť vo Video a video sa spustí.");
    await moveTo(key, "Video");
    if (!making) {
      st.pending = "VIDEO_JOB";
      if (!has.script) st.needScript = true;
      await agentRun(key, "queued");
    }
    st.stage = "Video";
  } else if (tr.kind === "invalid") {
    await comment(key, st, `E_STAGE:${st.stage}->${cur}`, `**E_STAGE:** z ${st.stage} rovno do ${cur} sa nedá, etapy idú po jednej. Karta je späť v ${st.stage}.`);
    await moveTo(key, st.stage);
  } else if (tr.kind === "return") {
    log.push(`${key}: RETURN ${st.stage} -> ${cur}`);
    if (!dry) {
      await pm("pm_update_agent_run", { task: key, preview_url: null, agent_run_status: cur === "Nápad" ? null : "needs_review" });
      if (st.stage === "Hotové") await pm("pm_remove_task_label", { task: key, label: READY_LABEL }); // Socials cancels unpublished posts
      await pm("pm_add_task_comment", { task: key, body: `Vrátené z ${st.stage} do ${cur}.${st.stage === "Hotové" ? " Nepublikované posty sa zrušia." : ""} Ďalší krok: komentár so zmenami alebo posun ďalej.` });
    }
    st.stage = cur;
    st.job = null;
    st.pending = null;
    st.needScript = false;
  } else if (tr.kind === "job") {
    if (tr.job === "FINALIZE") {
      const f = await finalize(key);
      log.push(`${key}: FINALIZE ${f.ok ? f.name : f.why}`);
      if (f.ok) {
        if (!dry) {
          await pm("pm_update_agent_run", { task: key, preview_url: f.url, agent_run_status: null });
          await pm("pm_add_task_label", { task: key, label: READY_LABEL });
          cleanRender(key);
          await pm("pm_add_task_comment", { task: key, body: `**Finál:** ${f.name} (príloha ${f.id}, ${f.duration} s). Na publikovanie presuň kartu do **Naplánované**: Socials ju zaradí do najbližšieho voľného slotu (8:00, 12:00, 20:00) a pošle cez Postiz.` });
        }
        st.stage = cur;
        if (movesItself(t)) await autoMove(key, "Naplánované", "finál je hotový"); // the Socials planner takes it from here
      } else {
        if (!dry) await pm("pm_add_task_comment", { task: key, body: `**E_FINAL:** ${f.why} Karta je späť v Ozvučení.` });
        await moveTo(key, "Ozvučenie");
        st.stage = "Ozvučenie";
      }
    } else {
      const g = gate(tr.job, key);
      if (!g.ok) {
        await comment(key, st, `${tr.job}:${g.code}:${g.why}`, `**${tr.job} čaká (${g.code}):** ${g.why}. Spustí sa samo, keď to bude vyriešené.`);
        await agentRun(key, "queued");
        st.pending = tr.job;
        st.stage = cur;
      } else if (!jobBusy(st)) {
        start(key, st, tr.job, { mode: "new", task: key, stage: cur });
        await agentRun(key, "running");
        st.stage = cur;
        st.pending = null;
      }
    }
  } else if (tr.kind === "script_then_video") {
    // picked idea (or a card from outside) in Video without a script: write it from the card, then the video (section 3)
    log.push(`${key}: script then video`);
    st.stage = cur;
    st.pending = "VIDEO_JOB";
    if (!(jobBusy(st) && SCRIPT_JOBS.has(st.job.kind))) {
      // scripts run one at a time: the others wait in the queue (section 3 starts them)
      st.needScript = true;
      st.scriptRetried = false;
      if (!dry) await pm("pm_add_task_comment", { task: key, body: "**Vybrané na video.** Najprv napíšem scenár, video sa spustí hneď po ňom." });
      await agentRun(key, "queued");
    }
  } else if (tr.kind === "first") {
    st.stage = cur;
  }

  // 2. human comments (only when no transition consumed this tick)
  if (fresh.length && ["none", "first"].includes(tr.kind) && !st.pending) {
    const job = commentJob(cur, t.agent_run_status, has);
    const payload = fresh.map((c) => ({ id: c.id, author: c.author?.name ?? c.agent_name ?? "?", at: c.created_at, body: c.body }));
    if (job === "REPLY") {
      if (!dry) await pm("pm_add_task_comment", { task: key, body: "Karta je v Hotové, video sa tu už nemení. Na publikovanie ju presuň do Naplánované; na úpravu späť (Ozvučenie, Video alebo Nápad pre scenár) a napíš zmenu znova." });
      st.cursor = fresh[fresh.length - 1].id;
    } else if (job === "SCRIPT_NEW" || job === "SCRIPT_REVISION") {
      if (!jobBusy(st) && (job === "SCRIPT_REVISION" || scriptNewStarted++ < SCRIPT_NEW_PER_TICK)) {
        start(key, st, job, job === "SCRIPT_NEW" ? { mode: "new", idea: key, picked: true, comments: payload } : { mode: "revision", task: key, comments: payload });
        await agentRun(key, "running");
        st.cursor = fresh[fresh.length - 1].id; // comments written during the run start exactly one more revision
      }
    } else if (job) {
      const g = gate(job, key);
      if (!g.ok) await comment(key, st, `${job}:${g.code}:${g.why}`, `**${job} čaká (${g.code}):** ${g.why}. Tvoje zmeny si pamätám a spustím ich, keď to bude vyriešené.`);
      else if (!jobBusy(st)) {
        start(key, st, job, { mode: "revision", task: key, stage: cur, comments: payload });
        await agentRun(key, "running");
        st.cursor = fresh[fresh.length - 1].id;
      }
    }
  }

  // 2b. a new idea queued by content-napady gets its script (one at a time, video and audio never start by themselves)
  if (cur === "Nápad" && t.agent_run_status === "queued" && !has.script && !jobBusy(st) && !autoScriptStarted) {
    const other = runningOf(SCRIPT_JOBS);
    if (other) log.push(`${key}: script waits (${other})`);
    else {
      start(key, st, "SCRIPT_NEW", { mode: "new", idea: key, picked: true });
      await agentRun(key, "running");
      autoScriptStarted = true;
    }
  }

  // 3. a queued heavy job whose blocker is gone (a video waiting for its script needs the script first)
  if (st.needScript && !has.script && !jobBusy(st) && !autoScriptStarted && !runningOf(SCRIPT_JOBS)) {
    start(key, st, "SCRIPT_NEW", { mode: "new", idea: key, picked: true });
    await agentRun(key, "running");
    autoScriptStarted = true;
    st.needScript = false;
  }
  if (st.pending === "VIDEO_JOB" && !has.script && !jobBusy(st) && !st.needScript) {
    const fresh2 = artifacts((await pm("pm_get_task", { task: key })).attachments);
    if (fresh2.script) has.script = true;
    else if (st.job?.done && SCRIPT_JOBS.has(st.job.kind) && !st.scriptRetried) {
      // one automatic retry: the validation errors go back to the writer as a comment (Marek 2026-11-26, IMP-1916)
      if (autoScriptStarted || runningOf(SCRIPT_JOBS)) { /* another script is being written: retry next tick */ } else {
      const fail = [...items].reverse().find((e) => e.kind === "comment" && e.agent_name === me && /^\*\*Scenár neprešiel kontrolou/.test(e.body ?? ""));
      log.push(`${key}: script retry`);
      st.scriptRetried = true;
      start(key, st, "SCRIPT_NEW", { mode: "new", idea: key, picked: true, comments: fail ? [{ id: fail.id, author: "kontrola scenára", at: fail.created_at, body: `Predchádzajúci pokus neprešiel kontrolou, oprav presne toto: ${fail.body}` }] : [] });
      await agentRun(key, "running");
      autoScriptStarted = true;
      }
    } else if (st.job?.done && SCRIPT_JOBS.has(st.job.kind)) {
      await comment(key, st, `E_SCRIPT:${nowIso.slice(0, 13)}`, "**Scenár sa nepodarilo napísať**, video sa nespustilo. Karta je späť v Nápade: napíš do nej komentár so zadaním a scenár sa napíše znova, potom ju presuň do Video.");
      await moveTo(key, "Nápad");
      st.stage = "Nápad";
      st.pending = null;
    }
  }
  if (st.pending && !jobBusy(st) && (st.pending !== "VIDEO_JOB" || has.script)) {
    const g = gate(st.pending, key);
    if (!g.ok) {
      await comment(key, st, `${st.pending}:${g.code}:${g.why}`, `**${st.pending === "VIDEO_JOB" ? "Video" : st.pending} čaká v poradí (${g.code}):** ${g.why}. Spustí sa samo.`);
      if (t.agent_run_status !== "queued") await agentRun(key, "queued"); // "v poradí", not "na kontrolu"
    }
    if (g.ok) {
      start(key, st, st.pending, { mode: "new", task: key, stage: cur });
      await agentRun(key, "running");
      st.pending = null;
    }
  }
  // 4. automatic production: move the card on when its step is done
  if (movesItself(t) && !jobBusy(st) && !st.pending && !st.needScript) {
    const now3 = cur === "Nápad" ? has : artifacts((await pm("pm_get_task", { task: key })).attachments);
    const next = autoNext({ cur, stage: st.stage, has: now3, runStatus: t.agent_run_status ?? null, canPick: isAutoCard(t) && !autoPicked && !producing() });
    if (next) {
      if (cur === "Nápad") autoPicked = true;
      await autoMove(key, next, { Video: "nový nápad sa vyrába", Ozvučenie: "video je hotové", Hotové: "ozvučenie je hotové" }[next]);
    }
  }

  st.updated_at = nowIso;
  if (!dry) writeJson(stateFile(key), st);
}
console.log(JSON.stringify({ dry, tasks: tasks.length, auto: auto.on, log }));
