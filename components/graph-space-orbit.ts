import { Box3, MathUtils, PerspectiveCamera, Quaternion, Ray, Vector3 } from "three";

export type SpacePose = { position: Vector3; rotation: Quaternion; target: Vector3 };
type SurfaceHit = (ray: Ray, limit: number) => number;

const UP = new Vector3(0, 1, 0);
const RIGHT = new Vector3(1, 0, 0);
const FORWARD = new Vector3(0, 0, -1);
export const NO_HIT = Infinity;

/** A bounded orbit in world space. The pivot retains its screen position when the camera turns. */
export class SpaceOrbit {
	readonly target = new Vector3();
	readonly bounds = new Box3();
	private readonly trial = new Vector3();
	private readonly direction = new Vector3();
	private readonly ray = new Ray();
	private readonly previousPosition = new Vector3();
	private readonly previousRotation = new Quaternion();
	private readonly turn = new Quaternion();
	private readonly pitch = new Quaternion();
	private readonly axis = new Vector3();
	private readonly offset = new Vector3();
	private readonly nextTarget = new Vector3();
	private dolly?: { anchor: Vector3; amount: number; minimum: number; maximum: number };
	private velocity = { x: 0, y: 0 };
	private animation?: { from: SpacePose; to: SpacePose; began: number; arc: number; duration: number; startOffset: Vector3; endOffset: Vector3 };

	constructor(private camera: PerspectiveCamera, private visible: () => boolean, private surface: SurfaceHit) {}

	/** Brain views cross the cortex; other shapes still stop at the first surface. */
	permitEntry = false;

	get distance() { return this.camera.position.distanceTo(this.target); }

	pose(): SpacePose {
		return { position: this.camera.position.clone(), rotation: this.camera.quaternion.clone(), target: this.target.clone() };
	}

	stop() {
		this.animation = undefined;
		this.dolly = undefined;
		this.velocity.x = this.velocity.y = 0;
	}

	lookAt(position: Vector3, target: Vector3): SpacePose {
		const view = this.camera.clone();
		view.position.copy(position);
		view.up.copy(UP);
		view.lookAt(target);
		return { position, target, rotation: view.quaternion };
	}

	go(to: SpacePose, duration = 0, arc = 0) {
		this.stop();
		this.bounds.clampPoint(to.target, to.target);
		if (duration) {
			const from = this.pose();
			const localOffset = ({ position, rotation, target }: SpacePose) => position.clone().sub(target).applyQuaternion(rotation.clone().invert());
			this.animation = { from, to, began: performance.now(), arc, duration, startOffset: localOffset(from), endOffset: localOffset(to) };
		}
		else {
			this.camera.position.copy(to.position);
			this.camera.quaternion.copy(to.rotation);
			this.target.copy(to.target);
			this.sync();
		}
	}

	update(now: number, seconds: number) {
		const flight = this.animation;
		if (flight) {
			const t = MathUtils.clamp((now - flight.began) / flight.duration, 0, 1);
			const blend = t * t * (3 - 2 * t);
			const { from, to } = flight;
			this.nextTarget.copy(from.target).lerp(to.target, blend);
			this.target.copy(this.bounds.clampPoint(this.nextTarget, this.nextTarget));
			this.camera.quaternion.copy(from.rotation).slerp(to.rotation, blend);
			// Follow an outward arc between views. At close range this avoids a chord through the object.
			this.direction.copy(FORWARD).applyQuaternion(this.camera.quaternion).negate();
			this.trial.copy(flight.startOffset).lerp(flight.endOffset, blend).applyQuaternion(this.camera.quaternion).add(this.target)
				.addScaledVector(this.direction, Math.sin(Math.PI * t) * flight.arc);
			if (flight.arc) this.clearView(this.trial, this.target);
			this.camera.position.copy(this.trial);
			this.sync();
			if (t === 1) this.animation = undefined;
			return true;
		}
		if (this.dolly) {
			const motion = this.dolly;
			const step = motion.amount * (1 - Math.exp(-Math.max(0.001, seconds) * 22));
			motion.amount -= step;
			const moved = this.zoom(motion.anchor, step, motion.minimum, motion.maximum);
			if (!moved || Math.abs(motion.amount) <= 0.006) this.dolly = undefined;
			return true;
		}
		const { x, y } = this.velocity;
		if (!Number.isFinite(x) || !Number.isFinite(y) || Math.hypot(x, y) < 0.025) return false;
		const decay = Math.exp(-Math.max(0.001, seconds) * 16);
		this.velocity.x *= decay;
		this.velocity.y *= decay;
		return this.rotate(x * (1 - decay) / 16, y * (1 - decay) / 16);
	}

	setPivot(point: Vector3) {
		if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) return;
		this.bounds.clampPoint(point, this.target);
	}

	orbit(dx: number, dy: number, height: number, seconds: number) {
		if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
		const safeHeight = Number.isFinite(height) && height > 1 ? height : 600;
		const safeSeconds = Number.isFinite(seconds) && seconds > 0.004 ? seconds : 1 / 60;
		const scale = 3.5 / safeHeight;
		const x = MathUtils.clamp(-dx * scale, -0.35, 0.35), y = MathUtils.clamp(-dy * scale, -0.35, 0.35);
		const turned = this.rotate(x, y);
		this.velocity.x = turned ? MathUtils.clamp(x / safeSeconds, -2.2, 2.2) : 0;
		this.velocity.y = turned ? MathUtils.clamp(y / safeSeconds, -2.2, 2.2) : 0;
	}

	private rotate(x: number, y: number) {
		if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
		this.turn.setFromAxisAngle(this.axis.copy(UP).applyQuaternion(this.camera.quaternion), x);
		this.pitch.setFromAxisAngle(this.axis.copy(RIGHT).applyQuaternion(this.camera.quaternion), y);
		this.turn.multiply(this.pitch);
		this.trial.copy(this.camera.position).sub(this.target).applyQuaternion(this.turn).add(this.target);
		if (!Number.isFinite(this.trial.x) || !Number.isFinite(this.trial.y) || !Number.isFinite(this.trial.z)) {
			this.stop();
			return false;
		}
		if (this.safeFraction(this.trial) < 0.999) { this.stop(); return false; }
		this.previousPosition.copy(this.camera.position);
		this.previousRotation.copy(this.camera.quaternion);
		this.camera.position.copy(this.trial);
		this.camera.quaternion.premultiply(this.turn);
		return this.accept();
	}

	pan(dx: number, dy: number, height: number) {
		if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
		const safeHeight = Number.isFinite(height) && height > 1 ? height : 600;
		const depth = this.offset.copy(this.target).sub(this.camera.position).dot(this.direction.copy(FORWARD).applyQuaternion(this.camera.quaternion));
		const scale = Math.max(3, Number.isFinite(depth) ? depth : 3) * 2 * Math.tan(MathUtils.degToRad(this.camera.fov / 2)) / safeHeight;
		this.offset.set(-dx * scale, dy * scale, 0).applyQuaternion(this.camera.quaternion);
		this.nextTarget.copy(this.target).add(this.offset);
		this.bounds.clampPoint(this.nextTarget, this.nextTarget).sub(this.target);
		this.trial.copy(this.camera.position).add(this.nextTarget);
		if (!Number.isFinite(this.trial.x) || !Number.isFinite(this.trial.y) || !Number.isFinite(this.trial.z)) return;
		const fraction = this.safeFraction(this.trial);
		this.previousPosition.copy(this.camera.position);
		this.previousRotation.copy(this.camera.quaternion);
		this.camera.position.lerp(this.trial, fraction);
		if (!this.accept()) return;
		this.target.addScaledVector(this.nextTarget, fraction);
		this.sync();
	}

	scroll(anchor: Vector3, amount: number, minimum: number, maximum: number) {
		if (!Number.isFinite(amount) || amount === 0 || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y) || !Number.isFinite(anchor.z)) return;
		this.animation = undefined;
		this.velocity.x = this.velocity.y = 0;
		// Immediately discard residual momentum when the scroll direction reverses so zooming back out responds on the first notch.
		const sameDirection = this.dolly && Math.sign(this.dolly.amount) === Math.sign(amount);
		const before = sameDirection && this.dolly!.anchor === anchor ? this.dolly!.amount : 0;
		this.dolly = { anchor, amount: MathUtils.clamp(before + amount, -1.0, 1.0), minimum, maximum };
	}

	zoom(point: Vector3, amount: number, minimum: number, maximum: number): boolean {
		if (!Number.isFinite(amount) || !Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) return false;
		const minDist = Number.isFinite(minimum) ? Math.max(0.1, minimum) : 0.1;
		const maxDist = Number.isFinite(maximum) ? Math.max(minDist + 1, maximum) : minDist + 1000;
		let distance = this.offset.subVectors(this.camera.position, point).length();
		if (distance < 0.01) {
			if (amount <= 0) {
				this.dolly = undefined;
				return false;
			}
			// Recover cleanly when camera sits on the anchor point by backing out along the view axis.
			this.offset.copy(FORWARD).applyQuaternion(this.camera.quaternion).negate().normalize();
			distance = 1;
			this.trial.copy(point).addScaledVector(this.offset, Math.max(minDist, 1));
			this.previousPosition.copy(this.camera.position);
			this.previousRotation.copy(this.camera.quaternion);
			this.camera.position.copy(this.trial);
			if (this.accept()) { this.setPivot(point); this.sync(); return true; }
			return false;
		}
		if (amount < 0 && distance <= minDist + 0.005) {
			this.dolly = undefined;
			return false;
		}
		if (amount > 0 && distance >= maxDist - 0.005) {
			this.dolly = undefined;
			return false;
		}
		const rate = Math.exp(MathUtils.clamp(amount, -0.85, 0.85));
		const span = amount > 0 ? Math.max(minDist, distance) : Math.max(0, distance - minDist);
		const desired = distance + span * (rate - 1);
		const move = MathUtils.clamp(desired, Math.min(distance, minDist), Math.max(distance, maxDist));
		if (Math.abs(move - distance) < 0.005) {
			this.dolly = undefined;
			return false;
		}
		this.trial.copy(point).addScaledVector(this.offset, move / distance);
		if (!Number.isFinite(this.trial.x) || !Number.isFinite(this.trial.y) || !Number.isFinite(this.trial.z)) return false;
		const fraction = this.safeFraction(this.trial);
		if (fraction < 0.01) {
			this.dolly = undefined;
			return false;
		}
		this.previousPosition.copy(this.camera.position);
		this.previousRotation.copy(this.camera.quaternion);
		this.camera.position.lerp(this.trial, fraction);
		if (this.accept()) { this.setPivot(point); this.sync(); return true; }
		return false;
	}

	/** Push a flight's camera to the outside surface on the target-to-camera ray. */
	private clearView(position: Vector3, target: Vector3) {
		if (this.permitEntry) return;
		const distance = this.direction.subVectors(position, target).length();
		if (!distance) return;
		this.direction.multiplyScalar(1 / distance);
		const far = distance + this.bounds.getSize(this.axis).length() + 16;
		this.ray.origin.copy(target).addScaledVector(this.direction, far);
		this.ray.direction.copy(this.direction).negate();
		const hit = this.surface(this.ray, far);
		if (hit < far - distance + 3) position.copy(target).addScaledVector(this.direction, far - hit + 3);
	}

	/** The camera can approach a surface but must stop before its first entry. */
	private safeFraction(position: Vector3) {
		if (this.permitEntry) return 1;
		const length = this.direction.subVectors(position, this.camera.position).length();
		if (length < 0.001) return 1;
		this.ray.set(this.camera.position, this.direction.multiplyScalar(1 / length));
		const hit = this.surface(this.ray, length + 3);
		return hit === NO_HIT ? 1 : MathUtils.clamp((hit - 3) / length, 0, 1);
	}

	sync() {
		const near = MathUtils.clamp(this.distance * 0.045, 0.18, 2.5);
		if (Math.abs(near - this.camera.near) > 0.015) {
			this.camera.near = near;
			this.camera.updateProjectionMatrix();
		}
		this.camera.updateMatrixWorld();
	}

	private accept() {
		this.sync();
		return true;
	}
}

type Branch = { bounds: Box3; faces: number[] | [Branch, Branch] };

/** Bounds around small triangle batches avoid a full 48k-triangle scan on each mouse move. */
export class CortexSurface {
	private readonly root: Branch;
	private readonly hit = new Vector3();
	private readonly a = new Vector3();
	private readonly b = new Vector3();
	private readonly c = new Vector3();

	constructor(private positions: Float32Array, private indices: Uint16Array | Uint32Array) {
		const faces = Array.from({ length: indices.length / 3 }, (_, i) => i * 3);
		const centers = new Float32Array(indices.length);
		for (const i of faces) for (let axis = 0; axis < 3; axis++) {
			centers[i + axis] = (positions[3 * indices[i]! + axis]! + positions[3 * indices[i + 1]! + axis]! + positions[3 * indices[i + 2]! + axis]!) / 3;
		}
		const point = new Vector3();
		const build = (group: number[]): Branch => {
			const bounds = new Box3();
			for (const i of group) for (let j = 0; j < 3; j++) bounds.expandByPoint(point.fromArray(positions, indices[i + j]! * 3));
			if (group.length <= 24) return { bounds, faces: group };
			const { x, y, z } = bounds.getSize(point);
			const axis = x >= y && x >= z ? 0 : y >= z ? 1 : 2;
			group.sort((a, b) => centers[a + axis]! - centers[b + axis]!);
			const middle = group.length >> 1;
			return { bounds, faces: [build(group.slice(0, middle)), build(group.slice(middle))] };
		};
		this.root = build(faces);
	}

	get bounds() { return this.root.bounds; }

	intersect(ray: Ray, limit: number, first = false) {
		let closest = limit;
		const { x, y, z } = ray.origin;
		const u = 1 / ray.direction.x, v = 1 / ray.direction.y, w = 1 / ray.direction.z;
		const visit = (branch: Branch) => {
			const { faces, bounds: { min, max } } = branch;
			if ((!Number.isFinite(u) && (x < min.x || x > max.x)) || (!Number.isFinite(v) && (y < min.y || y > max.y)) ||
				(!Number.isFinite(w) && (z < min.z || z > max.z))) return false;
			const start = Math.max(0, Number.isFinite(u) ? ((u >= 0 ? min.x : max.x) - x) * u : 0,
				Number.isFinite(v) ? ((v >= 0 ? min.y : max.y) - y) * v : 0, Number.isFinite(w) ? ((w >= 0 ? min.z : max.z) - z) * w : 0);
			const end = Math.min(Number.isFinite(u) ? ((u >= 0 ? max.x : min.x) - x) * u : Infinity,
				Number.isFinite(v) ? ((v >= 0 ? max.y : min.y) - y) * v : Infinity, Number.isFinite(w) ? ((w >= 0 ? max.z : min.z) - z) * w : Infinity);
			if (start >= closest || start > end) return false;
			if (typeof faces[0] !== "number") {
				for (const child of faces as [Branch, Branch]) if (visit(child)) return true;
				return false;
			}
			for (const i of faces as number[]) {
				this.a.fromArray(this.positions, this.indices[i]! * 3);
				this.b.fromArray(this.positions, this.indices[i + 1]! * 3);
				this.c.fromArray(this.positions, this.indices[i + 2]! * 3);
				if (!ray.intersectTriangle(this.a, this.b, this.c, true, this.hit)) continue;
				const distance = this.hit.distanceTo(ray.origin);
				if (distance >= closest) continue;
				closest = distance;
				if (first) return true;
			}
			return false;
		};
		visit(this.root);
		return closest < limit ? closest : NO_HIT;
	}
}
