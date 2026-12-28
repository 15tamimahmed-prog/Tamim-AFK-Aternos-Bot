"use strict";

// Gathers wool and wood, crafts a bed, sleeps in it at night and picks it up
// again in the morning. It never says anything in chat.
const { Movements, goals } = require("mineflayer-pathfinder");
const { Vec3 } = require("vec3");
const { addLog } = require("./logger");

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const ROAM = 96; // how far from where it joined it will look for materials

const isNight = (bot) => bot.time.timeOfDay >= 12550 && bot.time.timeOfDay <= 23450;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setupBed(bot, mcData, addInterval) {
  let busy = false;
  let home = null;
  let placedBed = null; // position of the bed this bot put down
  let lastProblem = "";

  const moves = new Movements(bot, mcData);
  moves.canDig = false; // never tunnel through anyone's build
  moves.scafoldingBlocks = [];
  moves.allow1by1towers = false;

  const items = (test) => bot.inventory.items().filter((i) => test(i.name));
  const count = (test) => items(test).reduce((n, i) => n + i.count, 0);
  const bedItem = () => items((n) => n.endsWith("_bed"))[0];
  const block = (name, distance) =>
    bot.findBlock({ matching: (b) => b.name === name, maxDistance: distance });

  async function goto(goal) {
    bot.pathfinder.setMovements(moves);
    const timer = setTimeout(() => bot.pathfinder.setGoal(null), 30000);
    try {
      await bot.pathfinder.goto(goal);
    } finally {
      clearTimeout(timer);
    }
  }
  const near = (p, range) => goto(new goals.GoalNear(p.x, p.y, p.z, range));

  async function collectDrops() {
    await sleep(800);
    const drops = Object.values(bot.entities).filter(
      (e) => e.name === "item" && e.position.distanceTo(bot.entity.position) < 8,
    );
    for (const drop of drops) {
      if (drop.isValid) await near(drop.position, 0).catch(() => {});
    }
    await sleep(500);
  }

  async function digAndCollect(target) {
    await near(target.position, 3);
    await bot.dig(bot.blockAt(target.position), true);
    await collectDrops();
  }

  // A log only counts if it is part of a tree, so houses are left alone.
  function isTree(position) {
    let top = position;
    const name = bot.blockAt(top).name;
    while (bot.blockAt(top.offset(0, 1, 0))?.name === name) top = top.offset(0, 1, 0);
    return [...SIDES, new Vec3(0, 1, 0)].some((d) => {
      const b = bot.blockAt(top.plus(d));
      return b?.name.endsWith("_leaves") && String(b.getProperties().persistent) !== "true";
    });
  }

  async function chopTree() {
    const logs = bot
      .findBlocks({ matching: (b) => b.name.endsWith("_log") && !b.name.startsWith("stripped_"), maxDistance: 64, count: 200 })
      .filter((p) => p.y - bot.entity.position.y < 4 && isTree(p))
      .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
    if (!logs.length) return false;
    await digAndCollect(bot.blockAt(logs[0]));
    return true;
  }

  async function huntSheep() {
    const sheep = bot.nearestEntity((e) => e.name === "sheep");
    if (!sheep) return false;
    const until = Date.now() + 40000;
    while (sheep.isValid && Date.now() < until) {
      await near(sheep.position, 2);
      await bot.lookAt(sheep.position.offset(0, 0.8, 0), true);
      if (sheep.position.distanceTo(bot.entity.position) < 3.5) bot.attack(sheep);
      await sleep(700);
    }
    await collectDrops();
    return true;
  }

  async function explore(what) {
    report(`Looking for ${what}`);
    const angle = Math.random() * Math.PI * 2;
    const step = 40;
    let x = bot.entity.position.x + Math.cos(angle) * step;
    let z = bot.entity.position.z + Math.sin(angle) * step;
    if (Math.hypot(x - home.x, z - home.z) > ROAM) [x, z] = [home.x, home.z];
    await goto(new goals.GoalNearXZ(x, z, 4));
  }

  async function craft(name, table = null) {
    const recipe = bot.recipesFor(mcData.itemsByName[name].id, null, 1, table)[0];
    if (!recipe) throw new Error(`cannot craft ${name} yet`);
    await bot.craft(recipe, 1, table);
    addLog(`[Bed] Crafted ${name}`);
  }

  // A spot next to the bot with `length` free blocks in a row on solid ground.
  function freeSpot(length) {
    const feet = bot.entity.position.floored();
    for (const dy of [0, -1, 1]) {
      for (const side of SIDES) {
        const cells = Array.from({ length }, (_, i) => feet.plus(side.scaled(i + 1)).offset(0, dy, 0));
        const free = cells.every(
          (c) =>
            bot.blockAt(c)?.name === "air" &&
            bot.blockAt(c.offset(0, -1, 0))?.boundingBox === "block",
        );
        if (free) return cells[0];
      }
    }
    return null;
  }

  async function place(item, length) {
    const spot = freeSpot(length);
    if (!spot) {
      await explore("flat ground");
      throw new Error("no room to place it here");
    }
    await bot.equip(item, "hand");
    await bot.placeBlock(bot.blockAt(spot.offset(0, -1, 0)), new Vec3(0, 1, 0));
    return spot;
  }

  // One step towards owning a bed; called again until it has one.
  async function gather() {
    const wool = items((n) => n.endsWith("_wool"));
    const byColour = {};
    for (const w of wool) byColour[w.name] = (byColour[w.name] || 0) + w.count;
    const colour = Object.keys(byColour).find((n) => byColour[n] >= 3);
    if (!colour) {
      if (!(await huntSheep())) await explore("sheep");
      return;
    }

    let table = block("crafting_table", 24);
    const tableItem = items((n) => n === "crafting_table")[0];
    const planksNeeded = table || tableItem ? 3 : 7;
    if (count((n) => n.endsWith("_planks")) < planksNeeded) {
      const log = items((n) => n.endsWith("_log"))[0];
      if (log) return craft(log.name.replace("_log", "_planks"));
      if (!(await chopTree())) await explore("trees");
      return;
    }

    if (!table) {
      if (!tableItem) return craft("crafting_table");
      table = bot.blockAt(await place(tableItem, 1));
    }
    await near(table.position, 2);
    await craft(colour.replace("_wool", "_bed"), bot.blockAt(table.position));
  }

  async function goToBed() {
    let bed = placedBed && bot.blockAt(placedBed);
    if (!bed || !bed.name.endsWith("_bed")) {
      placedBed = null;
      if (bedItem()) {
        placedBed = await place(bedItem(), 2);
        bed = bot.blockAt(placedBed);
      } else {
        bed = bot.findBlock({
          matching: (b) => b.name.endsWith("_bed"),
          maxDistance: 16,
        });
      }
    }
    if (!bed) return gather();
    await near(bed.position, 2);
    await bot.sleep(bed);
    addLog("[Bed] Sleeping");
  }

  async function pickUpBed() {
    const bed = bot.blockAt(placedBed);
    if (bed?.name.endsWith("_bed")) await digAndCollect(bed);
    placedBed = null;
  }

  function report(message) {
    if (message !== lastProblem) addLog(`[Bed] ${message}`);
    lastProblem = message;
  }

  addInterval(async () => {
    if (busy || bot.isSleeping || !bot.entity || !bot.game.dimension.includes("overworld")) return;
    busy = true;
    home = home || bot.entity.position.clone();
    try {
      if (isNight(bot)) await goToBed();
      else if (placedBed) await pickUpBed();
      else if (!bedItem()) await gather();
    } catch (e) {
      report(e.message);
    } finally {
      busy = false;
    }
  }, 5000);

  return { isBusy: () => busy };
}

module.exports = setupBed;
