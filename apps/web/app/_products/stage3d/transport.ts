import * as THREE from 'three';
import type { Rig } from './instrument';

function roundSlot(width: number, height: number) {
  const slot = new THREE.Shape();
  const r = height / 2, x = (width - height) / 2;
  slot.moveTo(-x, -r);
  slot.lineTo(x, -r);
  slot.absarc(x, 0, r, -Math.PI / 2, Math.PI / 2, false);
  slot.lineTo(-x, r);
  slot.absarc(-x, 0, r, Math.PI / 2, 1.5 * Math.PI, false);
  slot.closePath();
  return slot;
}

/** An eccentric pin drives a slotted yoke, a stamp, and a reusable conveyor. */
export function runners(rig: Rig) {
  const base = rig.deck(5.8, 3.06);
  const beltZ = .14;
  rig.slab(base, [0, .39, beltZ], [4.65, .38, 1.35], 'recess', .045);
  for (const x of [-2.32, 2.32]) {
    rig.cylinder(base, [x, .39, beltZ], .19, 1.35, 'z', 'body');
    for (const z of [-.63, .89]) {
      rig.slab(base, [x, .22, z], [.44, .40, .13], 'body', .06);
      rig.cylinder(base, [x, .39, z], .175, .16, 'z', 'panel');
    }
    rig.cylinder(base, [x, .39, 1.005], .087, .085, 'z', 'alloy');
  }
  for (const z of [-.61, .89]) {
    rig.slab(base, [0, .31, z], [4.56, .24, .105], 'panel', .04);
    rig.slab(base, [0, .41, z], [4.46, .023, .12], 'alloy', .009);
  }
  const treads = rig.joint(base, [0, .586, beltZ], [{}, { x: .13 }, { x: -.04 }, { x: .16 }, {}]);
  for (let i = 0; i < 22; i++) {
    rig.slab(treads, [-2.2 + i * .203, 0, 0], [.024, .009, 1.26], 'panel', .004);
  }

  // Two cast C-frames leave the front throat open for the passing job ticket.
  const casting = new THREE.Shape();
  casting.moveTo(.41, .14);
  casting.lineTo(1.32, .14);
  casting.lineTo(1.28, 1.65);
  casting.bezierCurveTo(1.26, 2.04, .98, 2.25, .63, 2.26);
  casting.lineTo(-.05, 2.26);
  casting.bezierCurveTo(-.33, 2.26, -.50, 2.05, -.5, 1.82);
  casting.lineTo(-.50, 1.62);
  casting.lineTo(-.13, 1.59);
  casting.bezierCurveTo(.26, 1.68, .67, 1.52, .69, 1.23);
  casting.lineTo(.69, .77);
  casting.quadraticCurveTo(.65, .50, .41, .40);
  casting.closePath();
  for (const x of [-.48, .48]) {
    rig.slab(base, [x, .10, -.88], [.51, .19, 1.03], 'panel', .075);
    rig.profile(base, [x, 0, 0], casting, .27, 'x', 'body', .028);
    for (const z of [-1.24, -.52]) rig.cylinder(base, [x, .207, z], .064, .038, 'y', 'alloy');
  }
  rig.cylinder(base, [0, 2.00, .04], .14, 1.48, 'x', 'alloy');
  rig.cylinder(base, [-.68, 2.00, .04], .40, .12, 'x', 'panel');
  rig.slab(base, [0, 1.96, -.73], [.74, .34, .59], 'panel', .08);

  const flywheel = rig.joint(base, [.79, 2, .04], [
    { rx: -.18 }, { rx: .52 }, { rx: Math.PI, delay: .20 }, { rx: 5.76 }, { rx: Math.PI * 2 },
  ], { rx: -1.28 });
  const rim = new THREE.Shape();
  rim.absarc(0, 0, .53, 0, Math.PI * 2, false);
  const bore = new THREE.Path();
  bore.absarc(0, 0, .388, 0, Math.PI * 2, true);
  rim.holes.push(bore);
  rig.profile(flywheel, [0, 0, 0], rim, .15, 'x', 'panel', .014);
  for (let i = 0; i < 3; i++) {
    const angle = i * Math.PI * 2 / 3;
    const spoke = rig.slab(flywheel, [0, .23 * Math.cos(angle), .23 * Math.sin(angle)],
      [.093, .39, .096], 'alloy', .028);
    spoke.rotation.x = angle;
  }
  rig.cylinder(flywheel, [.012, 0, 0], .158, .19, 'x', 'recess');
  const throwRadius = .27;
  rig.cylinder(flywheel, [.14, throwRadius, 0], .075, .29, 'x', 'alloy');
  rig.cylinder(flywheel, [.29, throwRadius, 0], .091, .046, 'x', 'trim');

  const yoke = rig.joint(base, [0, 2, .04], []);
  const fork = roundSlot(.88, .22);
  fork.holes.push(roundSlot(.68, .115));
  rig.profile(yoke, [1.005, 0, 0], fork, .088, 'x', 'alloy', .008);
  rig.cylinder(yoke, [1.005, -.38, .35], .046, .68, 'y', 'alloy');
  rig.slab(yoke, [.53, -.735, .35], [1.02, .11, .13], 'trim', .035);
  rig.cylinder(yoke, [.055, -.819, .35], .095, .18, 'y', 'alloy');
  rig.slab(yoke, [0, -.918, .1], [1.35, .18, 1.07], 'body', .075);
  rig.slab(yoke, [0, -1.04, .1], [1.22, .069, .94], 'trim', .045);
  rig.afterPose(() => { yoke.position.y = flywheel.position.y + throwRadius * Math.cos(flywheel.rotation.x); });

  // The detachable runner slides into the anvil from the back and returns after the job.
  rig.slab(base, [0, .32, -.68], [1.53, .40, .82], 'recess', .055);
  const runner = rig.joint(base, [0, .50, -.58], [
    { z: -.45 }, { z: .37 }, { z: .37 }, { z: .37 }, { z: -.45, delay: .18 },
  ]);
  rig.slab(runner, [0, 0, 0], [1.43, .24, 1.13], 'panel', .055);
  for (const x of [-.54, .54]) rig.slab(runner, [x, .127, 0], [.05, .012, .95], 'signal', .012);

  const job = rig.joint(base, [0, .626, beltZ], [
    { x: -1.77 }, { x: -.60 }, {}, { x: 1.65, delay: .30, rx: .25, y: .145 },
    { x: 1.65, rx: .25, y: .145 },
  ], { x: -2.25, y: -.12, rz: .58 });
  const tray = rig.joint(base, [1.65, .635, beltZ], [
    { y: -.17 }, { y: -.17 }, { y: -.17 }, { rx: .25, y: .073, delay: .50 }, { rx: .25, y: .073 },
  ]);
  rig.slab(tray, [0, 0, 0], [1.64, .074, 1.24], 'body', .046);
  const ticket = new THREE.Shape();
  ticket.moveTo(-.735, -.555);
  ticket.lineTo(.735, -.555);
  ticket.lineTo(.735, .39);
  ticket.lineTo(.575, .555);
  ticket.lineTo(-.735, .555);
  ticket.closePath();
  for (const z of [-.35, -.15, .05, .25, .43]) {
    const punch = new THREE.Path();
    punch.absarc(-.64, -z, .030, 0, Math.PI * 2, true);
    ticket.holes.push(punch);
  }
  rig.profile(job, [0, 0, 0], ticket, .045, 'y', 'ceramic', .004);
  const queued = rig.label(job, 'ci.yml', [.048, .029, 0], 1.16, .34, 'top', false, true);
  const file = rig.label(job, 'ci.yml', [.05, .029, -.30], 1.05, .19, 'top', false, true);
  const pass = rig.label(job, 'PASS', [.065, .03, .10], 1.13, .46, 'top', false, true);
  const status = ['queued', 'boot', 'exec', 'exit 0', 'idle'].map((word) =>
    rig.label(base, word, [.0, .32, .957], .98, .19, 'front', true));
  rig.onStep(step => {
    const i = Math.max(0, step);
    queued.visible = i < 3;
    file.visible = pass.visible = i >= 3;
    status.forEach((label, k) => { label.visible = k === i; });
  });
}

/** A carriage writes each word onto the same sheet. The final feed exposes the usage field. */
export function inference(rig: Rig) {
  const base = rig.deck(4.75, 3.38);
  const shell = new THREE.Shape();
  shell.moveTo(-1.34, .26);
  shell.quadraticCurveTo(-1.36, .42, -1.20, .55);
  shell.lineTo(-.57, .94);
  shell.quadraticCurveTo(-.39, 1.05, -.34, 1.21);
  shell.lineTo(-.28, 1.35);
  shell.lineTo(.88, 1.35);
  shell.quadraticCurveTo(1.21, 1.34, 1.21, 1.08);
  shell.lineTo(1.21, .30);
  shell.quadraticCurveTo(1.20, .18, 1.02, .18);
  shell.lineTo(-1.21, .18);
  shell.closePath();
  rig.slab(base, [0, .16, 0], [3.91, .27, 2.36], 'recess', .15);
  rig.profile(base, [0, 0, 0], shell, 3.77, 'x', 'body', .048);
  for (const side of [-1, 1]) {
    rig.profile(base, [side * 1.92, 0, 0], shell, .086, 'x', 'panel', .018);
  }

  // An open reel, winding hub and feed drum share the paper path behind the carriage.
  for (const x of [-1.57, 1.57]) {
    const bracket = roundSlot(.91, .34);
    const cheek = rig.profile(base, [x, 1.54, -.80], bracket, .11, 'x', 'trim', .014);
    cheek.rotation.x = -.98;
  }
  rig.cylinder(base, [0, 1.78, -.87], .096, 3.60, 'x', 'alloy');
  const reel = rig.joint(base, [0, 1.78, -.87], [
    { rx: -.1 }, { rx: -.91 }, { rx: -1.02 }, { rx: -2.05 },
  ]);
  rig.cylinder(reel, [0, 0, 0], .318, 2.63, 'x', 'ceramic');
  for (const x of [-1.36, 1.36]) {
    rig.cylinder(reel, [x, 0, 0], .40, .075, 'x', 'panel');
    rig.cylinder(reel, [x * 1.035, 0, 0], .18, .105, 'x', 'recess');
  }
  rig.cylinder(reel, [1.79, 0, 0], .256, .22, 'x', 'body');
  rig.cylinder(reel, [1.916, 0, 0], .173, .045, 'x', 'alloy');
  for (let i = 0; i < 12; i++) {
    const a = i * Math.PI / 6;
    const flute = rig.slab(reel, [1.79, .253 * Math.cos(a), .253 * Math.sin(a)],
      [.19, .025, .036], 'trim', .006);
    flute.rotation.x = a;
  }
  rig.cylinder(reel, [1.951, .087, 0], .030, .011, 'x', 'recess');
  rig.cylinder(base, [0, 1.38, -.17], .135, 2.97, 'x', 'recess');

  const strip = rig.joint(base, [0, 1.24, -.226], [
    { rx: -.14 }, { y: .39, z: -.055, rx: -.14 }, { y: .42, z: -.06, rx: -.14 },
    { y: 1.02, z: -.144, rx: -.14, delay: .1 },
  ], { y: -.32, z: .045, rx: -.14 });
  rig.slab(strip, [0, 0, 0], [2.65, 1.78, .032], 'ceramic', .016);
  const ink = (word: string, x: number, y: number, width: number, h: number) =>
    rig.label(strip, word, [x, y, .020], width, h, 'front', false, true);
  ink('Count to three', 0, .58, 2.33, .257);
  rig.slab(strip, [0, .354, .017], [2.16, .013, .004], 'trim', .002);
  const words = [
    ink('One', -.79, .12, .49, .275),
    ink('two', -.12, .12, .50, .275),
    ink('three', .65, .12, .78, .275),
  ];
  rig.slab(strip, [0, -.22, .017], [2.16, .012, .004], 'trim', .002);
  ink('usage.cost', -.12, -.52, 1.85, .24);
  for (const x of [-1.235, 1.235]) for (let i = 0; i < 8; i++) {
    rig.cylinder(strip, [x, -.74 + .210 * i, .018], .022, .004, 'z', 'recess');
  }

  // Two steel guide rods and one moving head leave the freshly printed line visible above the nib.
  for (const z of [.04, .34]) {
    rig.cylinder(base, [0, 1.42, z], .037, 3.37, 'x', 'alloy');
    for (const x of [-1.65, 1.65]) {
      rig.slab(base, [x, 1.36, z], [.12, .22, .15], 'panel', .035);
    }
  }
  const lead = rig.joint(base, [0, 1.475, .20], [
    { x: -1.28 }, { x: -.48, delay: .28 }, { x: .29, delay: .10 }, { x: -1.28 },
  ]);
  // The second advance starts after the preceding word has settled on the page.
  const carriage = rig.joint(lead, [0, 0, 0], [{}, {}, { x: .87, delay: .78 }, {}]);
  rig.slab(carriage, [0, 0, 0], [.40, .17, .47], 'panel', .045);
  rig.slab(carriage, [0, .098, .015], [.32, .035, .32], 'body', .026);
  rig.slab(carriage, [0, .13, -.18], [.086, .15, .125], 'alloy', .018);
  rig.slab(carriage, [0, .215, -.22], [.055, .035, .075], 'signal', .009);
  let currentStep = 0;
  rig.onStep(step => { currentStep = step; });
  rig.afterPose(() => {
    const printPosition = lead.position.x + carriage.position.x;
    [-.74, -.045, .82].forEach((x, i) => {
      words[i].visible = currentStep === 3 || (currentStep > 0 && printPosition >= x);
    });
  });

  // A sloped operator fascia follows the enclosure's front face.
  const fascia = rig.slab(base, [-.13, .777, .934], [3.09, .065, .67], 'panel', .065);
  fascia.rotation.x = .55;
  rig.slab(fascia, [-.40, .046, 0], [1.80, .026, .38], 'recess', .035);
  rig.label(fascia, 'completions', [-.40, .062, 0], 1.52, .23, 'top');
  for (let i = 0; i < 5; i++) {
    rig.slab(fascia, [.77 + .12 * i, .046, 0], [.042, .014, .31], 'recess', .012);
  }
}
