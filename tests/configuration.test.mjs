import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";
import { Bridge } from "../src/core/bridge.ts";
import { configurationSection } from "../src/settings/configuration.ts";
installFakeDom();
const flush = () => new Promise(setImmediate);
function setup(t) {
  const calls = [];
  for (const [method, result] of [
    ["configurationStatus", ""], ["configurationExport", null],
    ["configurationPreview", { appVersion:"0.5.16",settings:20,tasks:2,notes:1,snippets:3,dictation:true }],
    ["configurationImport", undefined], ["configurationRestart", undefined],
  ]) t.mock.method(Bridge, method, async (...args) => { calls.push([method, ...args]); return result; });
  const el = configurationSection();
  const button = text => el.find("button").find(b => b.textContent === text);
  const file = (text, size = 100) => { const picker = el.find("input")[0]; picker.files = [{name:"Synthetic backup.json",size,text:async()=>text}]; picker.fire("change"); };
  return {el, button, file, calls};
}
test("import is only staged after a valid preview and explicit restore; cancellation writes nothing", async t => {
  const {el,button,file,calls} = setup(t);
  file('{"synthetic":true}'); await flush();
  assert.equal(el.querySelector(".configuration-preview").hidden, false);
  assert.match(el.textContent,/Synthetic backup.json/);
  assert.equal(calls.some(c=>c[0]==="configurationImport"),false);
  button("Cancel").fire("click"); await flush();
  assert.equal(el.querySelector(".configuration-preview").hidden,true);
  assert.equal(calls.some(c=>c[0]==="configurationImport"),false);
  file('{"synthetic":true}'); await flush();
  button("Restore and restart").fire("click"); await flush();
  assert.deepEqual(calls.filter(c=>["configurationImport","configurationRestart"].includes(c[0])),
    [["configurationImport",'{"synthetic":true}'],["configurationRestart"]]);
});
test("oversized and invalid files never import or restart Nubo", async t => {
  const {el,button,file,calls} = setup(t);
  file("too large",8*1024*1024+1);await flush();
  assert.equal(calls.some(c=>c[0]==="configurationPreview"),false);
  t.mock.method(Bridge,"configurationPreview",async()=>{throw new Error("invalid format");});
  file("broken");await flush();
  button("Restore and restart").fire("click");await flush();
  assert.equal(el.querySelector(".configuration-preview").hidden,true);
  assert.equal(calls.some(c=>c[0]==="configurationImport"),false);
  assert.equal(calls.some(c=>c[0]==="configurationRestart"),false);
});
test("failed writes do not restart; cancelled exports do not claim a saved copy", async t => {
  const {el,button,file,calls} = setup(t);
  await flush();
  button("Export configuration").fire("click");await flush();
  assert.equal(el.find("p").some(p=>p.textContent==="Configuration exported."),false);
  file("{}");await flush();
  t.mock.method(Bridge,"configurationImport",async()=>{throw new Error("disk full");});
  button("Restore and restart").fire("click");await flush();
  assert.equal(calls.some(c=>c[0]==="configurationRestart"),false);
  assert.match(el.textContent,/Could not complete/);
});
