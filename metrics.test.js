"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseDemoReceipts } = require("./cli");
const { finalBurst, equipmentAtDeath } = require("./metrics");

function receipt({ speeds = [100], air = [], gap = 2, weapon = "ak47", killer = "ak47",
  holding = "AK-47", distance = 600, after = false, events = {}, death = {} } = {}) {
  const feed = {
    round_start: [{ tick: 1, total_rounds_played: 0 }],
    round_end: after ? [{ tick: 299 }] : [],
    player_death: [{ tick: 300, user_steamid: "1", user_team_num: 2, user_X: 0, user_Y: 0, user_Z: 0,
      user_active_weapon_name: holding, attacker_steamid: "2", attacker_team_num: 3,
      attacker_X: distance, attacker_Y: 0, attacker_Z: 0, weapon: killer, ...death }],
    weapon_fire: speeds.map((v, i) => ({ user_steamid: "1", user_velocity_X: v, user_velocity_Y: 0,
      user_is_airborne: air.includes(i), user_is_scoped: true, weapon, tick: 300 - gap - 6 * (speeds.length - i - 1) })),
    ...events,
  };
  const { payload } = parseDemoReceipts(null, {
    parseHeader: () => ({}), parseEvent: (_, key) => feed[key] || [],
    parseTicks: () => [{tick:300,steamid:"2",team_num:3},{tick:300,steamid:"3",team_num:3}],
  });
  return payload.players.find(p => p.steamid === "1").deaths[0];
}

test("movement is decided only by the actual opening even on long bursts", () => {
  const d = receipt({ speeds:[155, ...Array(11).fill(0)] });
  assert.equal(d.shots.length,12);
  assert.equal(d.movement_check,"over");
  for (const i of [1,2,3,6,11]) {
    const speeds = Array(12).fill(0);
    speeds[i] = 180;
    assert.deepEqual(receipt({speeds,air:[i]}).flags,[]);
    assert.deepEqual(receipt({speeds}).flags,[]);
  }
  const long = Array.from({length:31},(_,i)=>({weapon:"ak47",tick:100+i*6}));
  assert.equal(finalBurst(long,300,1).length,31);
  assert.equal(finalBurst(long,300,200).length,14);
});

test("same weapon, 16 tick gap, same round, recent fire", () => {
  const fires = [1,18,34].map(tick=>({tick,weapon:"ak47"}));
  assert.equal(finalBurst(fires,40,0).length,2);
  fires[1].weapon = "awp";
  assert.equal(finalBurst(fires,40,0).length,1);
  assert.equal(receipt({gap:64}).movement_check,"over");
  assert.equal(receipt({gap:65}).movement_check,"earlier_burst");
  assert.equal(receipt({gap:161}).movement_check,"no_shots");
});

test("range, tolerance, unsupported, missing, and airborne are distinct", () => {
  for (const [v,expected] of [[0,"within"],[73,"within"],[74,"borderline"],[88,"borderline"],[89,"over"],[null,"unknown_motion"]])
    assert.equal(receipt({speeds:[v]}).movement_check,expected);
  assert.equal(receipt({speeds:[undefined]}).shots[0].speed_u,null);
  assert.equal(receipt({distance:350}).movement_check,"close");
  assert.equal(receipt({distance:351}).movement_check,"over");
  assert.equal(receipt({distance:null}).movement_check,"unknown_range");
  assert.equal(receipt({weapon:"glock"}).movement_check,"unsupported");
  assert.deepEqual(receipt({air:[0]}).flags,["MID_AIR_SHOT"]);
  assert.deepEqual(receipt({weapon:"ssg08",air:[0]}).flags,[]);
  assert.equal(receipt({weapon:"awp"}).shots[0].threshold_u,34);
});

test("a sniper exemption needs a direct switch, within one second", () => {
  for (const weapon of ["awp","ssg08"]) {
    const events = {item_equip:[{tick:10,item:weapon,user_steamid:"1"},{tick:239,item:"knife",user_steamid:"1"}]};
    const args = {weapon,events,speeds:[0],holding:"Bayonet"};
    assert.deepEqual(receipt({...args,gap:64}).flags,[]);
    assert.equal(receipt({...args,gap:64}).equipment.switch_status,"likely");
    assert.ok(receipt({...args,gap:65}).flags.includes("CAUGHT_UTIL_OR_KNIFE"));
    events.item_equip.push({tick:238,item:"glock",user_steamid:"1"});
    assert.ok(receipt({...args,gap:64}).flags.includes("CAUGHT_UTIL_OR_KNIFE"));
    assert.equal(equipmentAtDeath("Knife",[],[{tick:294,weapon}],300).switch_status,"unverified");
  }
  assert.ok(receipt({weapon:"awp",holding:"Flashbang"}).flags.includes("CAUGHT_UTIL_OR_KNIFE"));
});

test("retain deaths while excluding post-round and fire damage from mechanical flags", () => {
  assert.deepEqual(receipt({after:true,holding:"Knife"}).flags,[]);
  assert.equal(receipt({killer:"inferno",holding:"Flashbang"}).non_combat_cause,"FIRE_DAMAGE");
  assert.deepEqual(receipt({killer:"inferno",holding:"Flashbang"}).flags,[]);
  assert.equal(receipt({death:{user_flash_duration:1.2}}).flashed,true);
  assert.equal(receipt({speeds:[],holding:"C4",events:{bomb_beginplant:[{tick:292,user_steamid:"1"}]}}).planting,true);
});

test("other targets and multi-attacker context stay distinct", () => {
  const events={player_hurt:[{attacker_steamid:"1",user_steamid:"3",weapon:"ak47",tick:298},
    ...["2","3"].map(id=>({attacker_steamid:id,user_steamid:"1",weapon:"ak47",tick:300}))]};
  assert.equal(receipt({events}).movement_check,"other_target");
  assert.deepEqual(receipt({events}).flags,["CROSSFIRED"]);
  events.player_hurt[1].tick = 299;
  events.player_hurt[1].dmg_health = 19;
  assert.equal(receipt({events}).prior_gun_damage,19);
});

test("trade time in milliseconds, capped at four seconds in the same round", () => {
  const first={tick:300,user_steamid:"1",user_team_num:2,attacker_steamid:"2",attacker_team_num:3};
  const trade={...first,user_steamid:"2",user_team_num:3,attacker_steamid:"3",attacker_team_num:2,tick:556};
  const events={player_death:[first,trade]};
  assert.equal(receipt({events}).trade_ms,4000);
  trade.tick++;
  assert.equal(receipt({events}).traded,false);
  trade.tick=320;
  events.round_start=[{tick:1,total_rounds_played:0},{tick:310,total_rounds_played:1}];
  assert.equal(receipt({events}).traded,false);
});
