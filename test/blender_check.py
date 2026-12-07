# Imports the files written by the smoke test into Blender and prints what arrived.
# Usage: node test/smoke.mjs <dir>
#        blender -b --factory-startup --python test/blender_check.py -- <dir>
import bpy, sys, os

d = sys.argv[sys.argv.index("--") + 1]


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def report(label):
    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    lo = [1e18] * 3
    hi = [-1e18] * 3
    tris = 0
    uv_ok = True
    for o in meshes:
        for v in o.data.vertices:
            w = o.matrix_world @ v.co
            for i in range(3):
                lo[i] = min(lo[i], w[i])
                hi[i] = max(hi[i], w[i])
        o.data.calc_loop_triangles()
        tris += len(o.data.loop_triangles)
        if not o.data.uv_layers:
            uv_ok = False
    textured = 0
    images = set()
    for m in bpy.data.materials:
        if not m.use_nodes:
            continue
        for n in m.node_tree.nodes:
            if n.type == "TEX_IMAGE" and n.image:
                textured += 1
                images.add((n.image.name, n.image.size[0], n.image.size[1], n.image.packed_file is not None))
    size = [round(hi[i] - lo[i], 2) for i in range(3)]
    loaded = sum(1 for im in images if im[1] > 0)
    print(f"RESULT {label}: objects={len(meshes)} tris={tris} size_xyz_m={size} min_z={round(lo[2], 2)} "
          f"materials={len(bpy.data.materials)} textured={textured} images_loaded={loaded}/{len(images)} uv={'yes' if uv_ok else 'MISSING'}")


for name in ("joined", "separate", "atlas"):
    reset()
    bpy.ops.import_scene.gltf(filepath=os.path.join(d, name + ".glb"))
    report(name + ".glb")

    reset()
    try:
        bpy.ops.wm.fbx_import(filepath=os.path.join(d, name + ".fbx"))
        report(name + ".fbx (new importer)")
    except Exception as e:
        print(f"RESULT {name}.fbx (new importer): ERROR {e}")

    reset()
    try:
        bpy.ops.import_scene.fbx(filepath=os.path.join(d, name + ".fbx"))
        report(name + ".fbx (legacy importer)")
    except Exception as e:
        print(f"RESULT {name}.fbx (legacy importer): ERROR {e}")
