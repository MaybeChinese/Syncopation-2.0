// npm run mics — lists the microphones (input devices) on this Mac, so you can pick one:
//   npm run dev -- --mic "Shure MV7"        (or put MIC_DEVICE=Shure MV7 in .env)
import { spawnSync } from "node:child_process";
import { hasCmd, isMac, isWin } from "../platform";
export {};

// Windows / Linux: list what the OS tools can see, else explain the no-install path. Always exits 0.
if (!isMac) {
  const noSox = hasCmd("sox") ? "" : `\nNote: recording from the terminal needs sox (${isWin ? "winget install ChrisBagwell.SoX" : "sudo apt install sox"}). Without it, use \`npm run type\`; the web app (npm run app) hears the theme through the browser mic in Chrome/Edge.`;
  if (isWin && hasCmd("ffmpeg")) {
    // ffmpeg prints the DirectShow devices on stderr, e.g.  [dshow @ 0x..] "Microphone (Realtek Audio)" (audio)
    const out = spawnSync("ffmpeg", ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], { encoding: "utf8" });
    const names = String(out.stderr ?? "").split(/\r?\n/).map(l => l.match(/"([^"]+)"\s*\(audio\)/)?.[1]).filter((n): n is string => !!n);
    if (names.length) {
      console.log("Microphones on this PC (DirectShow):\n");
      names.forEach(n => console.log(`  ${n}`));
      console.log(`\nUse one (needs sox):   npm run dev -- --mic "${names[0]}"   or add  MIC_DEVICE=${names[0]}  to .env`);
    } else console.log("ffmpeg found no audio input devices. Plug in a mic, or check Settings → System → Sound → Input.");
  } else if (!isWin && hasCmd("arecord")) {
    const out = spawnSync("arecord", ["-l"], { encoding: "utf8" });
    console.log("Capture devices (arecord -l):\n\n" + (String(out.stdout ?? "").trim() || "  (none found)"));
    console.log(`\nUse one (needs sox):   MIC_DEVICE=hw:<card>,<device>  in .env`);
  } else {
    console.log(isWin
      ? "Can't list microphones here without ffmpeg (winget install Gyan.FFmpeg). That's fine: the default mic is used."
      : "Can't list microphones here without arecord (alsa-utils). That's fine: the default mic is used.");
  }
  console.log(noSox);
  process.exit(0);
}

const r =spawnSync("system_profiler", ["SPAudioDataType", "-json"], { encoding: "utf8" });
if (r.status !== 0) { console.log("Couldn't read the audio devices (this needs macOS)."); process.exit(1); }
const items: any[] = JSON.parse(r.stdout).SPAudioDataType?.[0]?._items ?? [];
const mics = items.filter(d => Number(d.coreaudio_device_input ?? 0) > 0);
if (!mics.length) { console.log("No input devices found. Plug in the mic, or check System Settings → Sound → Input."); process.exit(0); }
console.log("Microphones on this Mac:\n");
for (const d of mics) {
  const isDefault = d.coreaudio_default_audio_input_device === "spaudio_yes";
  console.log(`  ${isDefault ? "★" : " "} ${d._name}   (${d.coreaudio_device_input} channel${Number(d.coreaudio_device_input) > 1 ? "s" : ""}${d.coreaudio_device_transport ? `, ${String(d.coreaudio_device_transport).replace("coreaudio_device_type_", "")}` : ""})`);
}
console.log(`\n★ = the Mac's current default input.\nUse one:   npm run dev -- --mic "${mics[0]._name}"\nOr always: add  MIC_DEVICE=${mics[0]._name}  to .env`);
console.log("Tip: Bluetooth headphones used as the mic drop to low-quality call audio; a wired / USB mic or the laptop mic sounds better.");
