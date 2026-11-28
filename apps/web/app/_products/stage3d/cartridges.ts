import { Path, Shape } from 'three';
import type { MotionPose, Rig } from './instrument';

type Parent = Rig['root'];

/** A keyed land pattern links the drive and the blade that boots from it. */
function disk(rig: Rig, sled: Parent) {
  rig.slab(sled, [0, 0, 0], [1.92, .245, 1.56], 'body', .12);
  rig.slab(sled, [0, .132, -.025], [1.72, .047, 1.34], 'recess', .09);
  rig.label(sled, 'rootfs', [0, .158, -.03], 1.33, .40, 'top', true);
  for (const [i, width] of [.20, .42, .20].entries()) {
    rig.slab(sled, [-.41 + i * .41, .160, .29], [width, .013, .036], 'signal', .009);
  }
  rig.slab(sled, [0, -.002, .78], [1.66, .145, .048], 'recess', .035);
  rig.slab(sled, [0, .020, .81], [.76, .052, .048], 'alloy', .014);
}

/** The detachable compute blade is visible above the pressure seal only when a machine owns it. */
function computeBlade(rig: Rig, blade: Parent) {
  rig.slab(blade, [0, .58, 0], [1.75, 1.19, .109], 'base', .075);
  rig.slab(blade, [0, .61, .062], [1.59, .95, .032], 'panel', .045);
  rig.slab(blade, [-.03, .68, .094], [1.08, .62, .052], 'recess', .06);
  rig.slab(blade, [-.03, .68, .135], [.93, .475, .065], 'ceramic', .042);
  rig.label(blade, 'kernel', [-.03, .68, .171], .77, .20, 'front', false, true);
  for (let i = 0; i < 9; i++) {
    const x = -.49 + i * .115;
    for (const y of [.343, 1.019]) rig.slab(blade, [x, y, .099], [.041, .075, .021], 'alloy', .008);
  }
  for (const x of [-.710, .710]) {
    for (const y of [.26, .87]) rig.slab(blade, [x, y, .098], [.095, .20, .044], 'trim', .019);
  }
  for (let i = 0; i < 12; i++) {
    if (i === 4) continue;
    rig.slab(blade, [-.70 + i * .124, .068, .064], [.084, .128, .020], 'alloy', .01);
  }
  rig.slab(blade, [0, 1.197, 0], [1.81, .12, .21], 'body', .038);
}

export function sandboxes(rig: Rig) {
  const dock = rig.deck(5.32, 3.96);
  const bayCenters = [-1.065, 1.065];
  rig.slab(dock, [0, .12, -.095], [4.78, .24, 3.15], 'base', .13);
  // The reader is hollow at the front and has two open blade slots along its top.
  rig.slab(dock, [0, .78, -.98], [4.7, 1.28, .96], 'body', .11);
  rig.slab(dock, [0, 1.446, -1.08], [4.57, .086, .67], 'panel', .055);
  rig.slab(dock, [0, .99, -.38], [4.67, .85, .34], 'body', .065);
  rig.slab(dock, [0, 1.431, -.36], [4.54, .058, .28], 'panel', .045);
  for (const x of [-2.24, 0, 2.24]) {
    rig.slab(dock, [x, .57, -.39], [x === 0 ? .15 : .21, .83, .65], 'base', .045);
    rig.slab(dock, [x, 1.47, -.61], [x === 0 ? .20 : .17, .068, .34], 'trim', .025);
  }
  rig.slab(dock, [0, 1.023, -.202], [4.24, .39, .03], 'recess', .04);
  const traceX = .96;
  const traceY = 1.022;
  const traceZ = -.178;
  const waves = rig.joint(dock, [traceX, traceY, traceZ], [], {});
  const baseline = rig.joint(dock, [traceX, traceY, traceZ], [], {});
  const samples = [[-.63, -.065], [-.42, -.065], [-.42, .08], [-.17, .08], [-.17, -.065],
    [.10, -.065], [.10, .08], [.40, .08], [.40, -.065], [.63, -.065]];
  for (let i = 1; i < samples.length; i++) {
    const [x0, y0] = samples[i - 1];
    const [x1, y1] = samples[i];
    rig.slab(waves, [(x0 + x1) / 2, (y0 + y1) / 2, 0],
      [Math.abs(x1 - x0) + .024, Math.abs(y1 - y0) + .024, .012], 'signal', .005);
  }
  rig.slab(baseline, [0, -.065, 0], [1.29, .018, .012], 'trim', .005);
  rig.onStep(step => {
    waves.visible = step === 1 || step === 3 || step === 4;
    baseline.visible = !waves.visible;
  });
  for (const x of [-2.08, 0, 2.08]) {
    rig.cylinder(dock, [x, 1.494, -1.23], .044, .013, 'y', 'base');
    rig.slab(dock, [x, 1.502, -1.23], [.054, .009, .011], 'trim', .001);
  }
  rig.label(dock, 'microVM', [-1.04, 1.025, -.174], 1.41, .35, 'front');
  for (let i = 0; i < 6; i++) {
    rig.slab(dock, [2.36, .80, -1.31 + .128 * i], [.022, .55, .045], 'recess', .015);
  }

  bayCenters.forEach(x => {
    rig.slab(dock, [x, .259, .54], [2, .037, 1.90], 'recess', .046);
    for (const side of [-1, 1]) {
      rig.slab(dock, [x + side * .945, .304, .54], [.051, .064, 1.82], 'alloy', .015);
    }
  });
  const mountedY = 1.46;
  const parkedY = -1.23;
  const computePoses: MotionPose[][] = [
    [{ y: .30 }, {}, { y: parkedY, delay: .13 }, {}, {}],
    [{ y: parkedY }, { y: parkedY }, { y: parkedY }, { y: parkedY }, { delay: .27 }],
  ];
  const drivePoses: MotionPose[][] = [
    [{ z: .61 }, { z: .66 }, { z: .96, delay: .15 }, { z: .67 }, { z: .83 }],
    [{ z: -1.02 }, { z: -1.02 }, { z: -1.02 }, { z: -1.02 }, { z: .83, delay: .08 }],
  ];
  bayCenters.forEach((x, index) => {
    const blade = rig.joint(dock, [x, mountedY, -.61], computePoses[index], { y: parkedY });
    computeBlade(rig, blade);
    const sled = rig.joint(dock, [x, .424, 0], drivePoses[index], { z: -.65 });
    disk(rig, sled);
  });

  // A sprung dust door keeps an unoccupied carrier bay visually empty.
  const dustDoor = rig.joint(dock, [1.065, .71, -.18], [{}, {}, {}, {}, { rx: -1.48 }]);
  rig.slab(dustDoor, [0, -.19, 0], [1.99, .38, .058], 'body', .027);
}

function indexWheel(rig: Rig, wheel: Parent) {
  rig.cylinder(wheel, [0, 0, 0], .41, .26, 'x', 'body');
  rig.cylinder(wheel, [.14, 0, 0], .353, .042, 'x', 'alloy');
  rig.cylinder(wheel, [.17, 0, 0], .265, .035, 'x', 'panel');
  rig.cylinder(wheel, [.20, 0, 0], .125, .04, 'x', 'recess');
  for (let i = 0; i < 20; i++) {
    const angle = i * Math.PI / 10;
    const tick = rig.slab(wheel, [.014, .400 * Math.cos(angle), .400 * Math.sin(angle)],
      [.174, .031, .021], 'trim', .006);
    tick.rotation.x = angle;
  }
  const pointer = rig.slab(wheel, [.194, .167, 0], [.02, .13, .042], 'signal', .007);
  pointer.rotation.x = .1;
}

// The perforations are a visible content fingerprint. A restore inherits the original pattern.
const content = [[0, 1, 4, 6], [0, 2, 3, 6], [1, 2, 5, 6]];

function archiveLeaf(tab: number, holes: number[]) {
  const sheet = new Shape();
  const halfWidth = 1.41;
  sheet.moveTo(-halfWidth + .075, .22);
  sheet.lineTo(halfWidth - .075, .22);
  sheet.quadraticCurveTo(halfWidth, .22, halfWidth, .295);
  sheet.lineTo(halfWidth, 1.93);
  sheet.lineTo(halfWidth - .10, 2.03);
  sheet.lineTo(tab + .41, 2.03);
  sheet.lineTo(tab + .36, 2.22);
  sheet.lineTo(tab - .36, 2.22);
  sheet.lineTo(tab - .41, 2.03);
  sheet.lineTo(-halfWidth + .075, 2.03);
  sheet.quadraticCurveTo(-halfWidth, 2.03, -halfWidth, 1.955);
  sheet.lineTo(-halfWidth, .295);
  sheet.quadraticCurveTo(-halfWidth, .22, -halfWidth + .075, .22);
  for (const bit of holes) {
    const x = .325 + (bit % 4) * .237;
    const y = 1.69 - Math.floor(bit / 4) * .215;
    const punch = new Path();
    punch.moveTo(x, y);
    punch.lineTo(x, y + .139);
    punch.lineTo(x + .154, y + .139);
    punch.lineTo(x + .154, y);
    punch.closePath();
    sheet.holes.push(punch);
  }
  return sheet;
}

function ruling(rig: Rig, page: Parent, z: number) {
  for (const y of [.51, .68, 1.27]) {
    rig.slab(page, [0, y, z], [2.46, .014, .009], 'trim', .003);
  }
}

export function volumes(rig: Rig) {
  const stand = rig.deck(4.97, 4.29);
  stand.rotation.y = -.24;
  const axleHeight = 1.18;
  const axleZ = -.23;
  for (const x of [-1.68, 1.68]) {
    rig.slab(stand, [x, .088, axleZ], [.43, .17, 1.72], 'body', .08);
    for (const side of [-1, 1]) {
      const leg = rig.slab(stand, [x, .626, axleZ + side * .25], [.22, 1.19, .19], 'base', .055);
      leg.rotation.x = -side * .39;
    }
    rig.cylinder(stand, [x, axleHeight, axleZ], .34, .30, 'x', 'panel');
  }
  rig.cylinder(stand, [0, axleHeight, axleZ], .29, 3.59, 'x', 'body');
  for (const x of [-1.38, 1.38]) {
    rig.cylinder(stand, [x, axleHeight, axleZ], .344, .09, 'x', 'alloy');
  }

  const wheel = rig.joint(stand, [1.98, axleHeight, axleZ], [
    { rx: -.61 }, { rx: .64 }, { rx: .64 }, { rx: .64 }, { rx: 1.43 },
  ]);
  indexWheel(rig, wheel);

  // New commits turn into the read head. The mounted host can unplug independently.
  const spreads = [
    [.91, 1.16, 1.16, 1.16, 1.26],
    [.09, .79, .79, .79, .98],
    [-.49, .04, .04, .04, .69],
    [-.99, -.73, -.73, -.73, -.12],
  ];
  const born = [0, 0, 1, 4];
  spreads.forEach((angles, i) => {
    const page = rig.joint(stand, [0, axleHeight, axleZ],
      angles.map(rx => ({ rx, delay: i === 3 ? .21 : .055 * i })), { rx: 1.11 - i * .085 });
    const tabX = [-.91, -.30, .31, .91][i];
    const pattern = content[i === 3 ? 1 : i];
    rig.profile(page, [0, 0, 0], archiveLeaf(tabX, pattern), .046, 'z', 'body', .005);
    ruling(rig, page, -.029);
    ruling(rig, page, .029);
    const stamp = rig.label(page, `v${i + 1}`, [tabX, 2.12, .027], .56, .205, 'front');
    const reverse = rig.label(page, `v${i + 1}`, [tabX, 2.12, -.027], .56, .205, 'front');
    reverse.rotation.y = Math.PI;
    const headline = rig.label(page, `v${i + 1}`, [-.68, 1.636, .027], .91, .53, 'front', true);
    const file = rig.label(page, i === 3 ? 'from v2' : '/work', [-.56, 1.02, .027], 1.17, .266, 'front');
    const ink = [stamp, reverse, headline, file];
    rig.onStep(step => {
      for (const mark of ink) mark.visible = Math.max(0, step) >= born[i];
    });
    for (const x of [-.99, .99]) {
      rig.slab(page, [x, .34, .041], [.18, .17, .02], 'recess', .017);
    }
  });

  // Guards are shorter than the index sheets, leaving the version tabs and read head visible.
  for (const side of [-1, 1]) {
    const guard = rig.joint(stand, [0, axleHeight, axleZ],
      (side > 0 ? [1.35, 1.51, 1.51, 1.51, 1.59] : [-1.24, -1.01, -1.01, -1.01, -.57])
        .map(rx => ({ rx })));
    rig.slab(guard, [0, .95, 0], [2.86, 1.31, .067], 'base', .054);
    for (const y of [.48, .59, 1.39, 1.50]) {
      rig.slab(guard, [0, y, -side * .041], [2.57, .013, .009], 'trim', .003);
    }
  }

  // The fork reads the punched edge on the right side of the selected page.
  const head = rig.joint(stand, [1.49, axleHeight, axleZ], [
    { rx: .09 }, { rx: .04, delay: .24 }, { rx: .04 }, { rx: .04 }, { rx: .98 },
  ]);
  rig.slab(head, [0, .75, 0], [.075, 1.52, .11], 'alloy', .024);
  rig.slab(head, [-.072, 1.47, .045], [.21, .15, .2], 'panel', .031);
  rig.slab(head, [-.09, 1.47, .151], [.14, .043, .009], 'signal');
  rig.cylinder(head, [0, 0, 0], .19, .13, 'x', 'trim');

  const plug = rig.joint(stand, [.17, .19, 1.12],
    [{ z: -.04 }, { z: -.04 }, { z: .58 }, { z: -.04 }, { z: -.04 }], { z: .58 });
  rig.slab(stand, [.17, .195, .66], [2.31, .34, .65], 'body', .075);
  rig.slab(stand, [.17, .192, .995], [1.91, .225, .015], 'recess', .04);
  rig.slab(plug, [0, 0, -.20], [1.68, .165, .58], 'alloy', .045);
  for (let i = 0; i < 9; i++) {
    rig.slab(plug, [-.68 + i * .169, .089, -.31], [.073, .015, .24], 'recess', .01);
  }
  rig.slab(plug, [0, 0, .11], [2.14, .29, .47], 'base', .078);
  rig.label(plug, 'mount', [-.31, .15, .12], 1.01, .255, 'top');
  rig.slab(plug, [.75, .153, .13], [.28, .011, .042], 'signal');
}
