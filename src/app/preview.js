// 3D preview of the exported file itself: whatever shows here is exactly what gets downloaded.

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

export class Preview {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100000);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.model = null;
    this.active = false;
    this.wire = false;
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
  }

  resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setActive(on) {
    if (this.active === on) return;
    this.active = on;
    if (on) {
      this.resize();
      const tick = () => {
        if (!this.active) return;
        this.controls.update();
        this.renderer.render(this.scene, this.camera);
        requestAnimationFrame(tick);
      };
      tick();
    }
  }

  clear() {
    if (!this.model) return;
    this.scene.remove(this.model);
    this.model.traverse((o) => {
      if (!o.isMesh) return;
      o.geometry.dispose();
      for (const m of [].concat(o.material)) { m.map?.dispose(); m.dispose(); }
    });
    this.model = null;
  }

  setWireframe(on) {
    this.wire = on;
    this.model?.traverse((o) => { if (o.isMesh) o.material.wireframe = on; });
  }

  async show(blob) {
    const gltf = await new GLTFLoader().parseAsync(await blob.arrayBuffer(), '');
    this.clear();
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    gltf.scene.traverse((o) => {
      if (!o.isMesh) return;
      const old = o.material;
      // The textures already contain real-world lighting, so show them unlit.
      if (old.map) old.map.anisotropy = maxAniso;
      o.material = new THREE.MeshBasicMaterial({ map: old.map || null, color: old.map ? 0xffffff : old.color, side: THREE.DoubleSide, wireframe: this.wire });
      old.dispose();
    });
    this.model = gltf.scene;
    this.scene.add(this.model);
    this.frame();
  }

  frame() {
    if (!this.model) return;
    const box = new THREE.Box3().setFromObject(this.model);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const span = Math.max(size.x, size.z, size.y * 1.5, 1);
    this.controls.target.copy(center);
    // Look from the south-east, with north (-Z) pointing away.
    this.camera.position.set(center.x + span * 0.75, center.y + span * 0.8, center.z + span * 1.05);
    this.camera.near = span / 500;
    this.camera.far = span * 60;
    this.camera.updateProjectionMatrix();
    this.controls.minDistance = span / 50;
    this.controls.maxDistance = span * 12;
    this.controls.update();
  }
}
