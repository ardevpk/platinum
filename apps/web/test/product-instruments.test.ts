import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { PRODUCT_PAGES } from '../app/_products/products';
import { Rig } from '../app/_products/stage3d/instrument';

test('a linkage can reverse mid-stroke and reduced motion immediately seats it', () => {
  const rig = new Rig();
  const arm = rig.joint(rig.root, [0, 1, 0], [{}, { y: 1, delay: .2 }]);
  rig.pose(0, 0, true);
  assert.equal(rig.pose(1, .1, false), true);
  assert.equal(arm.position.y, 1);
  rig.pose(1, .14, false);
  const intermediate = arm.position.y;
  assert.ok(intermediate > 1 && intermediate < 2);
  rig.pose(0, 0, false);
  assert.equal(arm.position.y, intermediate);
  rig.pose(0, 0, true);
  assert.equal(arm.position.y, 1);
  rig.pose(1, 0, true);
  assert.equal(arm.position.y, 2);
});

test('every step has a WebP still and each walkthrough changes without WebGL', () => {
  for (const product of Object.values(PRODUCT_PAGES)) {
    const images = product.steps.map((_, index) => {
      const file = resolve(import.meta.dirname, '../public/product-art', product.slug + '-' + index + '.webp');
      const data = readFileSync(file);
      assert.equal(data.toString('ascii', 8, 12), 'WEBP');
      return data.toString('base64');
    });
    // A restarted sandbox returns to its earlier running pose.
    assert.ok(new Set(images).size > 1, product.name + ' needs multiple visual states');
  }
});

test('linked parts follow a direct step selection and tolerate a neutral entry pose', () => {
  const rig = new Rig();
  const driver = rig.joint(rig.root, [0, 1, 0], [{}, { y: .6 }]);
  const follower = rig.joint(rig.root, [0, 0, 0], []);
  const steps: number[] = [];
  rig.onStep(step => steps.push(step));
  rig.afterPose(() => { follower.position.y = driver.position.y - .4; });

  rig.pose(-1, 0, true);
  rig.pose(1, 0, true);
  assert.ok(Math.abs(follower.position.y - 1.2) < 1e-6);
  rig.pose(1, 1 / 60, false);
  rig.pose(0, 0, true);
  assert.equal(follower.position.y, .6);
  assert.deepEqual(steps, [-1, 1, 0]);
});
