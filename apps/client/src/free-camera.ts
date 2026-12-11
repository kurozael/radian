import { Angles, Component, Input, MathX, Time, Vector3, property, register } from "@radianengine/engine/client";

/**
 * Debug fly camera: hold right mouse (or lock the pointer) to look, WASD to move, Space/Ctrl for up
 * and down, Shift to go fast, mouse wheel to change speed.
 */
@register("Sample.FreeCamera", { title: "Free Camera", hidden: true })
export class FreeCamera extends Component {
  /** Units per second before the Shift boost. */
  @property speed = 600;

  /** Current look angles. */
  private angles = Angles.zero;

  protected override onAwake(): void {
    this.angles = this.worldRotation.angles();
  }

  /** Point the camera at a world position from where it currently stands. */
  lookAt(target: Vector3): void {
    this.angles = Angles.fromDirection(target.sub(this.worldPosition));
    this.worldRotation = this.angles.toRotation();
  }

  protected override onUpdate(): void {
    if (Input.down("Attack2") || Input.isPointerLocked) {
      const look = Input.analogLook;
      this.angles = new Angles(MathX.clamp(this.angles.pitch + look.pitch, -89, 89), this.angles.yaw + look.yaw, 0);
    }

    if (Input.mouseWheel.y !== 0)
      this.speed = MathX.clamp(this.speed * Math.pow(1.25, Input.mouseWheel.y), 10, 200000);

    const rotation = this.angles.toRotation();
    const move = Input.analogMove;
    let direction = rotation.forward.mul(move.x).add(rotation.left.mul(move.y));
    if (Input.down("Jump"))
      direction = direction.add(Vector3.up);

    if (Input.down("Duck"))
      direction = direction.sub(Vector3.up);

    const speed = this.speed * (Input.down("Run") ? 4 : 1);
    if (!direction.isNearZeroLength)
      this.worldPosition = this.worldPosition.add(direction.normal.mul(speed * Time.delta));

    this.worldRotation = rotation;
  }
}
