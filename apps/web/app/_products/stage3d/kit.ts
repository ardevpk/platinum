/** Critically damped spring. Retargeting preserves both position and velocity. */
export class Spring {
  private velocity = 0;

  constructor(public value: number, public target = value) {}

  step(dt: number, instant: boolean): boolean {
    const distance = this.value - this.target;
    if (instant || (Math.abs(distance) < .0005 && Math.abs(this.velocity) < .002)) {
      this.value = this.target;
      this.velocity = 0;
      return false;
    }

    const rate = 7.8;
    const impulse = this.velocity + rate * distance;
    const decay = Math.exp(-rate * dt);
    this.value = this.target + (distance + impulse * dt) * decay;
    this.velocity = (this.velocity - rate * impulse * dt) * decay;
    return true;
  }
}
