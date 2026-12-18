import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { EventEmitter } from "node:events";
import { connectPointer, follow, showImage, forget } from "../src/pointer.ts";

test("LevCon draws across strip sections and dispatches only to the hovered control", async t => {
    const pipe = new EventEmitter();
    pipe.write = pipe.setEncoding = () => {};
    t.mock.method(net, "connect", () => pipe);
    connectPointer();
    pipe.emit("connect");
    const art = {};
    let presses = 0, turns = 0;
    const control = (id, column, dial) => ({
        id, coordinates:{column,row:0}, device:{id:"P",size:{columns:4,rows:2}},
        isDial:() => dial, async setFeedback({pointer}) { art[id] = decodeURIComponent(pointer); },
        async setImage(image) { art[id] = image; },
    });
    const key = control("one",0,false);
    for (const a of [key,control("left",0,true),control("right",1,true)])
        follow(a, async () => presses++, async ticks => turns += ticks);
    const base = "data:image/svg+xml;utf8," + encodeURIComponent("<svg><text>Test</text></svg>\n");
    await showImage(key,base);
    const send = (type,context,dial,x) => pipe.emit("data",JSON.stringify({
        type,context,dial,x,deck:"P",column:0,row:dial && type !== "hover" ? 2 : 0,
        y:48,size:130,pitchY:96,insetX:24,insetY:7,ticks:2,
    })+"\n");
    send("hover","one",false,65);
    assert.match(decodeURIComponent(art.one), /Test.*translate/);
    send("press","one",false);
    send("hover","left",true,129);
    assert.equal(art.one,base);
    assert.match(art.left,/translate\(198 50\)/);
    assert.match(art.right,/translate\(-2 50\)/);
    send("turn","left",true);
    send("press","one",false);
    send("press","left",true);
    forget("left");
    send("press","left",true);
    send("leave");
    assert.equal(presses,2);
    assert.equal(turns,2);
    assert.doesNotMatch(art.right,/translate/);
});
