const adb = require("../src/main/adb")
;(async () => {
  adb.init()
  const d = await adb.listDevices()
  console.log("devices", d.devices.map(x => x.serial + ":" + x.state).join(", "))
  const s = d.devices.find(x => x.state === "device")
  const t0 = Date.now()
  const f = await adb.mirrorFrame(s.serial)
  console.log("frame", f.bytes, "bytes", f.ms + "ms", "total", Date.now() - t0 + "ms")
  const size = await adb.screenSize(s.serial)
  console.log("size", size)
  process.exit(0)
})().catch(e => { console.error("ERR", e.message); process.exit(1) })

