import * as THREE from 'three';
import type { Rig } from './instrument';

const profileStamp = [
  '01110',
  '10001',
  '10101',
  '11011',
  '01010',
];

function stampPixels(draw: (column: number, row: number) => void) {
  profileStamp.forEach((row, y) => {
    [...row].forEach((pixel, x) => {
      if (pixel === '1') draw(x, y);
    });
  });
}

function drawGlobe(ctx: CanvasRenderingContext2D) {
  ctx.save();
  ctx.translate(769, 272);
  ctx.rotate(-.28);
  const radius = 136;
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#c2aadf';
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.stroke();
  for (const width of [42, 94]) {
    ctx.beginPath();
    ctx.ellipse(0, 0, width, radius, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  for (const y of [-86, 0, 86]) {
    const width = Math.sqrt(radius * radius - y * y);
    ctx.beginPath();
    ctx.moveTo(-width, y);
    ctx.quadraticCurveTo(0, y + 22, width, y);
    ctx.stroke();
  }
  ctx.restore();
}

function screenGlass(rig: Rig, parent: THREE.Group) {
  const canvas = document.createElement('canvas');
  canvas.width = 1000;
  canvas.height = 484;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  const glass = new THREE.Mesh(
    new THREE.PlaneGeometry(3.22, 1.56),
    new THREE.MeshBasicMaterial({ map: texture, toneMapped: false }),
  );
  glass.position.set(0, 1.15, .173);
  parent.add(glass);

  function paint(step: number) {
    if (!ctx) return;
    const authenticated = step === 1 || step === 4;
    const waiting = step === 3;
    ctx.fillStyle = '#191b1d';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (step !== 2) {
      ctx.fillStyle = '#292b2e';
      ctx.fillRect(0, 0, canvas.width, 80);
      ctx.fillStyle = '#c3c5ca';
      ctx.font = '32px Menlo, monospace';
      ctx.fillText('checkout-bot', 104, 53);
      for (const x of [32, 52, 72]) {
        ctx.beginPath();
        ctx.arc(x, 41, 4, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = '#ededef';
      ctx.font = '600 77px Menlo, monospace';
      ctx.fillText(authenticated ? 'Signed in' : waiting ? 'CDP ready' : 'Chromium', 43, 274);
      ctx.fillStyle = '#b6b7bc';
      ctx.font = '36px Menlo, monospace';
      ctx.fillText(authenticated ? 'Saved profile' : waiting ? 'Awaiting client' : 'New context', 48, 331);

      if (authenticated) {
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#776a88';
        ctx.beginPath();
        ctx.roundRect(646, 153, 237, 237, 20);
        ctx.stroke();
        ctx.fillStyle = '#c3a7ec';
        stampPixels((x, y) => ctx.fillRect(677 + x * 36, 184 + y * 36, 34, 34));
      } else if (waiting) {
        // Two opposed plug halves, with air between their contacts.
        ctx.lineWidth = 10;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#c3a7ec';
        for (const side of [-1, 1]) {
          ctx.save();
          ctx.translate(769, 272);
          ctx.scale(side, 1);
          ctx.beginPath();
          ctx.moveTo(136, 0);
          ctx.lineTo(96, 0);
          ctx.moveTo(92, -38);
          ctx.lineTo(50, -38);
          ctx.lineTo(50, 38);
          ctx.lineTo(92, 38);
          ctx.closePath();
          ctx.moveTo(50, -14);
          ctx.lineTo(23, -14);
          ctx.moveTo(50, 14);
          ctx.lineTo(23, 14);
          ctx.stroke();
          ctx.restore();
        }
      } else {
        drawGlobe(ctx);
      }
    }
    texture.needsUpdate = true;
  }
  paint(0);
  rig.onStep(paint);
}

export function browsers(rig: Rig) {
  const base = rig.deck(5.65, 3.65);
  const axisX = -.55;
  const axisY = .57;
  const axisZ = -1;

  // The trunnion brackets and the storage slot stay on the deck as the lid folds.
  for (const side of [-1, 1]) {
    const x = axisX + side * 1.83;
    rig.slab(base, [x, .19, axisZ], [.27, .38, .58], 'panel', .08);
    rig.cylinder(base, [x, axisY, axisZ], .225, .26, 'x', 'body');
    rig.cylinder(base, [x + side * .14, axisY, axisZ], .17, .04, 'x', 'alloy');
    rig.cylinder(base, [x + side * .166, axisY, axisZ], .11, .035, 'x', 'recess');
    rig.slab(base, [x + side * .192, axisY, axisZ], [.008, .135, .022], 'trim', .009);
    rig.slab(base, [x, .045, axisZ], [.42, .09, .8], 'base', .07);
  }

  const lid = rig.joint(base, [axisX, axisY, axisZ], [
    { rx: -.18 }, { rx: -.09 }, { rx: 1.60, delay: .24 }, { rx: -.26 }, { rx: -.13 },
  ], { rx: .82 });
  rig.cylinder(lid, [0, 0, 0], .137, 3.53, 'x', 'alloy');
  for (const x of [-1.28, 0, 1.28]) {
    rig.cylinder(lid, [x, 0, 0], .185, x === 0 ? 1.36 : .81, 'x', 'body');
    for (const side of [-1, 1]) {
      rig.cylinder(lid, [x + side * (x === 0 ? .65 : .38), 0, 0], .19, .028, 'x', 'trim');
    }
  }
  rig.slab(lid, [0, 1.12, -.075], [3.66, 2.17, .36], 'body', .135);
  rig.slab(lid, [0, 1.15, .091], [3.43, 1.82, .12], 'panel', .095);
  rig.slab(lid, [0, 1.15, .15], [3.27, 1.61, .042], 'recess', .042);
  screenGlass(rig, lid);
  // The underside is visible during Pause, so give it its own service cover.
  rig.slab(lid, [0, 1.12, -.263], [3.38, 1.86, .038], 'panel', .10);
  // Back-facing artwork reads from the front edge of the closed case.
  const cover = new THREE.Group();
  cover.position.set(0, 1.1, -.287);
  cover.rotation.x = Math.PI;
  lid.add(cover);
  rig.slab(cover, [-.42, -.07, 0], [2.09, 1.2, .027], 'base', .08);
  rig.slab(cover, [-.42, -.07, .016], [1.95, .99, .018], 'recess', .05);
  rig.label(cover, 'Saved', [-.78, -.07, .027], .86, .31, 'front');
  stampPixels((x, y) => {
    rig.slab(cover, [-.06 + x * .089, .12 - y * .089, .032], [.079, .079, .010], 'signal', .005);
  });
  for (let i = 0; i < 8; i++) {
    rig.slab(cover, [.76 + i * .091, .06, .01], [.041, 1.04, .024], 'recess', .019);
  }
  for (const x of [-1.5, 1.5]) for (const y of [-.70, .70]) {
    rig.cylinder(cover, [x, y, .004], .042, .02, 'z', 'trim');
    rig.slab(cover, [x, y, .015], [.048, .009, .006], 'recess', .002);
  }

  // The profile seats independently of the hinged display and stays on disk.
  rig.slab(base, [axisX, .09, .54], [3.62, .18, 1.78], 'panel', .115);
  rig.slab(base, [axisX, .179, .58], [2.92, .025, 1.53], 'recess', .07);
  for (const x of [axisX - 1.48, axisX + 1.48]) {
    rig.slab(base, [x, .204, .54], [.1, .085, 1.62], 'body', .025);
  }
  const profile = rig.joint(base, [axisX, .24, .63], [
    { z: .35 }, {}, {}, {}, {},
  ]);
  rig.slab(profile, [0, 0, 0], [2.74, .105, 1.38], 'body', .07);
  rig.slab(profile, [0, .055, 0], [2.59, .022, 1.23], 'panel', .06);
  rig.slab(profile, [0, .002, .69], [2.77, .144, .095], 'body', .039);
  rig.slab(profile, [-.25, .072, 0], [1.9, .025, .88], 'base', .05);
  rig.label(profile, 'Profile', [-.53, .088, .04], 1.10, .32, 'top');
  stampPixels((x, y) => {
    rig.slab(profile, [.15 + x * .089, .09, -.18 + y * .089], [.079, .013, .079], 'signal', .005);
  });
  for (let i = 0; i < 4; i++) {
    rig.slab(profile, [.84 + i * .09, .07, .06], [.031, .011, .66], 'recess', .014);
  }
  rig.slab(profile, [-.21, 0, .742], [1.15, .064, .02], 'alloy', .024);

  // A keyed CDP plug retracts when the session closes. The ridged grip and
  // narrow conductor make the gap visible even at the smallest stage size.
  const jackX = 1.91;
  rig.slab(base, [jackX, .22, -.49], [.91, .44, 1.83], 'panel', .10);
  rig.slab(base, [jackX, .27, .431], [.74, .35, .058], 'base', .045);
  rig.cylinder(base, [jackX, .29, .478], .208, .061, 'z', 'alloy');
  rig.cylinder(base, [jackX, .29, .516], .158, .03, 'z', 'recess');
  rig.label(base, 'CDP', [jackX, .447, -.035], .67, .25, 'top');
  for (let i = 0; i < 6; i++) {
    rig.slab(base, [jackX, .446, -.60 - i * .10], [.60, .015, .033], 'recess', .012);
  }

  const connector = rig.joint(base, [jackX, .29, .52], [
    {}, {}, { z: .54 }, { z: .54 }, {},
  ]);
  rig.cylinder(connector, [0, 0, -.104], .064, .20, 'z', 'alloy');
  rig.cylinder(connector, [0, 0, -.055], .107, .105, 'z', 'ceramic');
  rig.cylinder(connector, [0, 0, .047], .153, .10, 'z', 'alloy');
  rig.cylinder(connector, [0, 0, .20], .171, .22, 'z', 'body');
  for (let i = 0; i < 12; i++) {
    const angle = i * Math.PI / 6;
    const rib = rig.slab(connector, [.169 * Math.cos(angle), .169 * Math.sin(angle), .20],
      [.016, .036, .16], 'panel', .007);
    rib.rotation.z = angle;
  }
  rig.cylinder(connector, [0, 0, .32], .152, .041, 'z', 'alloy');
  rig.cylinder(connector, [0, 0, .39], .107, .13, 'z', 'body');
  for (const [i, radius] of [.13, .116, .101, .086].entries()) {
    rig.cylinder(connector, [0, 0, .374 + i * .052], radius, .036, 'z', 'base');
  }

  // The return leg feeds into the fixed guide as the coupler disconnects.
  const cablePath = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0, .47), new THREE.Vector3(.012, -.042, .78),
    new THREE.Vector3(.095, -.143, 1.02), new THREE.Vector3(.35, -.17, 1.10),
    new THREE.Vector3(.60, -.152, .98), new THREE.Vector3(.693, -.116, .72),
    new THREE.Vector3(.70, -.114, .38), new THREE.Vector3(.70, -.114, -1.66),
  ]);
  const cable = new THREE.Mesh(
    new THREE.TubeGeometry(cablePath, 72, .067, 14, false),
    new THREE.MeshStandardMaterial({ color: 0x525258, roughness: .67, metalness: .08 }),
  );
  cable.castShadow = cable.receiveShadow = true;
  connector.add(cable);
  rig.slab(base, [jackX + .70, .12, -.95], [.32, .24, 1.09], 'base', .082);
  rig.cylinder(base, [jackX + .70, .176, -.41], .118, .09, 'z', 'trim');
  rig.cylinder(base, [jackX + .70, .176, -.355], .083, .024, 'z', 'recess');
}
