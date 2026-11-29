// After deploy: entry rules of the board "Obsah" (Marek 2026-11-29). Run: node <this file>
import { pmTool } from "/home/marek/brain-src/repo/runner/pm.mjs";
const V = "*_video-v*.mp4", F = "*_final-v*.mp4";
const statuses = [
  { name: "Nápad", color: "gray", category: "to_do" },
  { name: "Video", color: "purple", category: "in_progress", requires_previous: true },
  { name: "Ozvučenie", color: "orange", category: "in_progress", requires_previous: true, required_attachment: V, required_message: "Video ešte nebolo vytvorené. Počkaj na komentár „Video v1“ s náhľadom, potom kartu presuň do Ozvučenia." },
  { name: "Hotové", color: "teal", category: "in_review", requires_previous: true, required_attachment: F, required_message: "Finálne video s hlasom ešte neexistuje. Počkaj, kým ozvučenie skončí." },
  { name: "Naplánované", color: "yellow", category: "in_review", requires_previous: true, required_attachment: F, required_message: "Bez finálneho videa sa nedá plánovať. Karta musí prejsť Hotové." },
  { name: "Publikované", color: "green", category: "complete", requires_previous: true, required_attachment: F, required_message: "Publikovať sa dá iba hotové video z Naplánované." },
  { name: "Zrušené", color: "gray", category: "cancelled" },
];
const r = await pmTool("pm_set_task_list_statuses", { task_list: "Internal / Obsah a sociálne siete / Obsah", statuses }, { tokenEnv: "CONTENT_PM_TOKEN" });
console.log(typeof r === "string" ? r : JSON.stringify(r).slice(0, 1500));
