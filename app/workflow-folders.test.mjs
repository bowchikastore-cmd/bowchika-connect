import assert from "node:assert/strict";
import { organize } from "./workflow-folders";
import { parseConditions } from "./automation-draft";

const known = new Set(["a","b","c"]);
let state = [];
function run(op,id,name="",ids=[]) {
  state = organize(state,op,id,name,ids,known,id);
}
run("create","1","Website");
run("create","2","Other");
run("move","1","",["a","b","b"]);
assert.deepEqual(state[0].ids,["a","b"]);
run("move","2","",["b"]);
assert.deepEqual(state.map(f=>f.ids),[["a"],["b"]]);
assert.throws(()=>run("move","1","",["foreign"]));
assert.throws(()=>run("create","3"," website "));
run("rename","1","Store");
assert.equal(state[0].name,"Store");
run("move","unfiled","",["b"]);
run("remove","1");
assert.deepEqual(state,[{id:"2",name:"Other",ids:[]}]);
const link = {winbackDays:30,winbackSegment:"gid://shopify/Segment/123"};
assert.deepEqual(parseConditions(JSON.stringify(link)),link);
assert.throws(()=>parseConditions({winbackSegment:"invalid"}));
