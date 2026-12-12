// Plodder, the harness mascot (slow and steady), flat 2D: a violet slime with little drips and a two-nub tuft (operator's pick) leaning in from the bottom of a dark tile, big white eyes with pupils
// that move, two sparkles, and an antenna whose tip shows the state colour. Eyes only, no mouth.
// One drawing for everything: the dashboard header (animated by CSS classes in index.html), the browser tab icon
// (a still frame) and the app icons (rendered to PNG by icons.cjs).
//   mascotSvg(state, { id, rx, size })
//   state: working | reading | waiting | idle | happy | sad | sleeping | down | offline
(function () {
  const TIP = { working: "#7cc4ff", reading: "#7cc4ff", waiting: "#7cc4ff", idle: "#5ee0a0", happy: "#5ee0a0", sad: "#ff8a80",
    sleeping: "#c3cad6", down: "#7b8494", offline: "#7b8494" };
  const LX = 194, RX = 326, EY = 338;                   // eye centres, in the character's own tilted frame

  // Body shapes (in the tilted frame). dy moves the face and antenna to suit the shape.
  const SHAPES = {
    dome:     { d: "M60 590 C48 360 132 214 262 214 C396 214 486 344 474 590 Z", dy: 0 },
    squircle: { d: "M196 196 H336 C428 196 474 242 474 334 V620 H64 V334 C64 242 110 196 196 196 Z", dy: -6, shade: false },
    mochi:    { d: "M92 430 C66 318 140 206 264 206 C388 206 460 318 434 430 C420 484 360 500 264 500 C168 500 106 484 92 430 Z", dy: -10, shade: false },
    cat:      { d: "M60 590 C50 410 86 300 140 252 L146 150 L226 214 C252 208 278 208 302 214 L382 150 L388 254 C444 306 482 420 474 590 Z", dy: 0 },
    pebble:   { d: "M26 610 C26 426 120 292 264 292 C408 292 500 426 500 610 Z", dy: 70 },
    // irregular, organic shapes
    lumpy:    { d: "M44 610 C34 470 66 376 126 330 C146 252 206 204 280 212 C350 220 382 266 402 298 C462 318 500 424 482 610 Z", dy: 4, ant: [284, 214] },
    bumps:    { d: "M48 610 C46 430 78 306 136 272 C142 222 194 198 226 228 C246 186 310 182 330 226 C362 200 414 216 414 266 C472 298 492 420 482 610 Z", dy: 8, ant: [282, 200] },
    lopsided: { d: "M38 610 C26 380 88 196 200 186 C300 178 344 256 400 330 C452 384 494 466 492 610 Z", dy: 10, ex: -20, ant: [214, 188] },
    kidney:   { d: "M64 610 C34 456 82 300 166 258 C214 234 240 262 280 254 C332 242 384 220 434 282 C484 344 494 474 474 610 Z", dy: 18, ant: [360, 238] },
    slime:    { d: "M110 420 C90 300 160 210 262 210 C364 210 436 300 418 420 C414 450 402 468 394 488 C388 508 368 510 362 490 C354 468 338 470 332 490 C326 518 292 520 286 492 C280 468 256 468 248 492 C240 516 208 514 204 488 C198 468 178 466 172 484 C164 506 138 504 138 482 C136 460 116 448 110 420 Z", dy: -8, shade: false, tuft: [262, 212] },
    wobble:   { d: "M18 610 C28 470 86 364 166 334 C216 316 238 302 290 296 C382 288 468 380 500 610 Z", dy: 64, ant: [300, 296] },
  };
  const star = (cx, cy, r) => `M${cx} ${cy - r} Q${cx} ${cy} ${cx + r} ${cy} Q${cx} ${cy} ${cx} ${cy + r} Q${cx} ${cy} ${cx - r} ${cy} Q${cx} ${cy} ${cx} ${cy - r} Z`;

  function eyes(state, c) {
    // An open eye: white oval with a dark pill pupil. dx/dy aim the pupil; ry squashes the eye.
    // lid: how much of the eye a body-coloured upper lid covers (0..1), for a focused look. Clipped to the eye and
    // turned against the body's tilt so it is level on screen (following the tilt made it look cross).
    const open = (x, { ry = 56, px = 10, py = 4, pr = 18, lid = 0 } = {}) => `<g class="eye"><ellipse cx="${x}" cy="${EY}" rx="48" ry="${ry}" fill="#fff"/>`
      + `<g class="pupil"><rect x="${x + px - pr}" y="${EY + py - pr * 1.6}" width="${pr * 2}" height="${pr * 3.2}" rx="${pr}" fill="${c.ink}"/></g>`
      + (lid ? `<clipPath id="${c.id}-e${x}"><ellipse cx="${x}" cy="${EY}" rx="53" ry="${ry + 5}"/></clipPath>`
        + `<rect x="${x - 80}" y="${EY - ry - 60}" width="160" height="${60 + 2 * ry * lid}" fill="${c.body}" clip-path="url(#${c.id}-e${x})" transform="rotate(-14 ${x} ${EY - ry + 2 * ry * lid})"/>` : "") + `</g>`;
    const line = (d) => `<path d="${d}" fill="none" stroke="#fff" stroke-width="16" stroke-linecap="round" stroke-linejoin="round"/>`;
    const tear = `<path class="tear" d="M${RX + 44} ${EY + 44} q-14 22 0 30 q14 -8 0 -30 z" fill="#9fd8ff"/>`;
    const cross = (x) => line(`M${x - 24} ${EY - 24} l48 48 M${x + 24} ${EY - 24} l-48 48`);
    switch (state) {
      case "working":  return `<g class="eyes">${open(LX, { lid: .38, py: 12 })}${open(RX, { lid: .38, py: 12 })}</g>`;            // focused
      case "reading":  return `<g class="eyes">${open(LX, { lid: .22, px: -4, py: 16, pr: 16 })}${open(RX, { lid: .22, px: -4, py: 16, pr: 16 })}</g>`; // eyes down on the page
      case "waiting":  return `<g class="eyes">${open(LX, { ry: 60, px: 6, py: -18 })}${open(RX, { ry: 60, px: 6, py: -18 })}</g>`;   // looking up, expectant
      case "happy":    return `<g class="eyes">${line(`M${LX - 36} ${EY + 12} q36 -48 72 0`)}${line(`M${RX - 36} ${EY + 12} q36 -48 72 0`)}</g>`;
      case "sleeping": return `<g class="eyes">${line(`M${LX - 36} ${EY} q36 28 72 0`)}${line(`M${RX - 36} ${EY} q36 28 72 0`)}</g>`;
      case "down":     return `<g class="eyes">${cross(LX)}${cross(RX)}</g>`;
      case "sad":      return `<g class="eyes">${open(LX, { ry: 46, px: 6, py: 18, pr: 15 })}${open(RX, { ry: 46, px: -6, py: 18, pr: 15 })}${tear}</g>`;
      case "offline":  return `<g class="eyes">${open(LX, { ry: 48, px: 0, py: 0, pr: 10 })}${open(RX, { ry: 48, px: 0, py: 0, pr: 10 })}</g>`;
      default:         return `<g class="eyes">${open(LX)}${open(RX)}</g>`;
    }
  }

  // A small dark mouth under the eyes: a line or a small shape per state.
  function mouth(state, c) {
    const x = (LX + RX) / 2, y = EY + 80;
    const s = (d, w = 10) => `<path class="mouth" d="${d}" fill="none" stroke="${c.ink}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
    switch (state) {
      case "happy":    return `<path class="mouth" d="M${x - 26} ${y - 6} q26 4 52 0 q-4 32 -26 32 q-22 0 -26 -32 z" fill="${c.ink}"/>`;   // open grin
      case "working":  return s(`M${x - 14} ${y} h28`);                                   // set, concentrating
      case "reading":  return s(`M${x - 9} ${y + 2} h18`);                                 // small, mumbling along
      case "waiting":  return `<ellipse class="mouth" cx="${x}" cy="${y + 2}" rx="9" ry="11" fill="${c.ink}"/>`;   // little "oh?"
      case "sad":      return s(`M${x - 18} ${y + 10} q18 -16 36 0`);
      case "sleeping": return `<ellipse class="mouth" cx="${x}" cy="${y + 2}" rx="7" ry="6" fill="${c.ink}"/>`;
      case "down":     return s(`M${x - 22} ${y + 4} q5.5 -8 11 0 q5.5 8 11 0 q5.5 -8 11 0 q5.5 8 11 0`, 8);   // queasy wiggle
      case "offline":  return s(`M${x - 12} ${y + 4} q12 -6 24 0`, 9);                    // unsure
      default:         return s(`M${x - 18} ${y - 2} q18 16 36 0`);                         // small smile
    }
  }

  window.mascotSvg = function (state = "idle", o = {}) {
    const id = o.id ?? "m", rx = o.rx ?? 112, tip = TIP[state] ?? TIP.idle, size = o.size ? `width="${o.size}" height="${o.size}"` : "";
    const grey = state === "down" || state === "offline";
    const c = grey ? { tile: "#262b38", body: "#8a91a3", shade: "#788096", ink: "#262b38", spark: "#4a5162" }
                   : { tile: "#151a3a", body: "#7058ff", shade: "#5c45ea", ink: "#151a3a", spark: "#ffffff" };
    const sh = SHAPES[o.shape ?? window.MASCOT_SHAPE ?? "slime"] ?? SHAPES.dome, shape = sh.d;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" ${size} class="mascot m-${state}" role="img" aria-label="Plodder: ${state}">
  <defs>
    <clipPath id="${id}-clip"><rect width="512" height="512" rx="${rx}"/></clipPath>
    <clipPath id="${id}-shape"><path d="${shape}"/></clipPath>
  </defs>
  <g clip-path="url(#${id}-clip)">
    <rect width="512" height="512" fill="${c.tile}"/>
    <path class="spark" d="${star(118, 128, 40)}" fill="${c.spark}"/>
    <path class="spark s2" d="${star(196, 76, 22)}" fill="${c.spark}" opacity=".85"/>
    <g transform="translate(-14 6) rotate(14 256 512)">
      <g class="body">
        ${sh.tuft ? (() => { const [x, y] = sh.tuft, f = grey ? "#6b7385" : tip;
          // Two short rounded nubs, tucked behind the head so the body covers their roots. Coloured by state.
          return `<g class="tip"><rect x="${x - 34}" y="${y - 40}" width="30" height="56" rx="15" fill="${f}" transform="rotate(-16 ${x - 19} ${y})"/>`
            + `<rect x="${x + 2}" y="${y - 52}" width="30" height="68" rx="15" fill="${f}" transform="rotate(14 ${x + 17} ${y})"/></g>`; })()
        : (() => { const [bx, by] = sh.ant ?? [290, 224 + sh.dy], tx = bx + 32, ty = by - 84;
          return `<path d="M${bx} ${by + 8} C${bx + 2} ${by - 30} ${bx + 12} ${by - 58} ${tx - 4} ${ty + 10}" fill="none" stroke="${c.body}" stroke-width="16" stroke-linecap="round"/>
          <circle class="glow" cx="${tx}" cy="${ty}" r="32" fill="${tip}" opacity="${grey ? 0 : 0.25}"/>
          <circle class="tip" cx="${tx}" cy="${ty}" r="20" fill="${tip}" stroke="${grey ? "#5b6375" : "none"}" stroke-width="5" ${grey ? 'stroke-dasharray="6 6"' : ""}/>`; })()}
        <path d="${shape}" fill="${c.body}"/>
        ${sh.shade === false ? "" : `<path d="M390 236 C450 300 492 430 484 600 L600 600 L600 200 Z" fill="${c.shade}" clip-path="url(#${id}-shape)"/>`}
        <g transform="translate(${sh.ex ?? 0} ${sh.dy})">${eyes(state, { ...c, id })}${mouth(state, c)}
        ${state === "sleeping" ? `<g class="zz" fill="#ffffff" font-family="system-ui, sans-serif" font-weight="800"><text x="380" y="246" font-size="46">z</text><text x="418" y="204" font-size="32" opacity=".75">z</text></g>` : ""}</g>
      </g>
    </g>
  </g>
</svg>`;
  };
})();
