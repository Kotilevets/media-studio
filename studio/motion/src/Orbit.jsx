import React, { useLayoutEffect, useRef } from 'react';
import * as THREE from 'three';

// Each renderer belongs to one mounted composition. Only transforms change when
// seeking, so out-of-order frame rendering produces the same pose as playback.
function sculpture(canvas, accent) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(900, 900, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 40);
  camera.position.z = 10;

  const light = (color, intensity, x, y, z) => {
    const source = new THREE.DirectionalLight(color, intensity);
    source.position.set(x, y, z);
    scene.add(source);
  };
  light(0xfffaf0, 3.3, -4, 6, 3);
  light(0x858aff, 4.5, 2, -3, -3);
  light(accent, 6, 3, 1, -2);
  scene.add(new THREE.HemisphereLight(0xe1ecff, 0x343451, 0.68));
  const silver = new THREE.MeshStandardMaterial({ color: 0xd4e1f3, roughness: 0.3, metalness: 0.48 });
  const enamel = new THREE.MeshStandardMaterial({ color: accent, roughness: 0.24, metalness: 0.18 });
  const glow = new THREE.MeshBasicMaterial({ color: accent });
  const mesh = (parent, geometry, material) => {
    const object = new THREE.Mesh(geometry, material);
    parent.add(object);
    return object;
  };
  const sphere = new THREE.SphereGeometry(1, 64, 40);
  mesh(scene, sphere, enamel).scale.setScalar(0.9);
  const rings = [1.32, 1.97, 2.6].map((radius, i) => {
    const plane = new THREE.Group();
    scene.add(plane);
    mesh(plane, new THREE.TorusGeometry(radius, 0.028, 12, 144), silver);
    mesh(plane, new THREE.TorusGeometry(radius + 0.09, 0.007, 6, 144), glow);
    const rotor = new THREE.Group();
    plane.add(rotor);
    mesh(rotor, new THREE.TorusGeometry(radius, 0.054, 12, 80, 2.1), enamel);
    const moon = mesh(rotor, sphere, i === 1 ? enamel : silver);
    moon.position.x = radius;
    moon.scale.setScalar(0.13 + i * 0.038);
    const point = mesh(rotor, sphere, glow);
    point.position.x = -radius;
    point.scale.setScalar(0.065);
    return { plane, rotor };
  });
  return {
    draw(time) {
      rings.forEach(({ plane, rotor }, i) => {
        plane.rotation.set(1 + 0.25 * Math.sin(time * 0.46 + i), 0.4 * Math.cos(time * 0.35 + i),
          0.46 + i * 1.04 + time * 0.18, 'ZXY');
        rotor.rotation.z = 0.48 + 2.14 * i + time * (i === 1 ? -0.84 : 1.26 - i * 0.33);
      });
      renderer.render(scene, camera);
    },
    dispose() {
      const geometries = new Set();
      scene.traverse(child => { if (child.isMesh) geometries.add(child.geometry); });
      geometries.forEach(geometry => geometry.dispose());
      [silver, enamel, glow].forEach(material => material.dispose());
      renderer.dispose();
    },
  };
}

export function Orbit({ accent, time }) {
  const canvas = useRef(null);
  const model = useRef(null);
  useLayoutEffect(() => {
    model.current = sculpture(canvas.current, accent);
    return () => model.current.dispose();
  }, [accent]);
  useLayoutEffect(() => model.current.draw(time), [time, accent]);
  return <canvas ref={canvas} width={900} height={900} style={{ position: 'absolute', right: 35, top: 24 }} />;
}
