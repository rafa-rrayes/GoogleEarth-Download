// Writes a captured scene as a binary FBX 7.4 file with the textures embedded.
// Layout follows what Autodesk tools and Blender write: Y-up, centimetres, one Phong material per texture.

const enc = new TextEncoder();
const VERSION = 7400;
const HEAD_MAGIC = [...enc.encode('Kaydara FBX Binary  '), 0x00, 0x1a, 0x00];
const FILE_ID = [0x28, 0xb3, 0x2a, 0xeb, 0xb6, 0x24, 0xcc, 0xc2, 0xbf, 0xc8, 0xb0, 0x2a, 0xa9, 0x2b, 0xfc, 0xf1];
const FOOT_ID = [0xfa, 0xbc, 0xab, 0x09, 0xd0, 0xc8, 0xd4, 0x66, 0xb1, 0x76, 0xfb, 0x83, 0x1c, 0xf7, 0x26, 0x7e];
const FOOT_MAGIC = [0xf8, 0x5a, 0x8c, 0x6a, 0xde, 0xf5, 0xd9, 0x7e, 0xec, 0xe9, 0x0c, 0xe3, 0x75, 0x8f, 0x29, 0x0b];
const SENTINEL = 13;
const SEP = '\x00\x01';

// ---- property constructors -------------------------------------------------------------------------------
const I = (v) => ({ t: 'I', v });
const D = (v) => ({ t: 'D', v });
const L = (v) => ({ t: 'L', v: BigInt(v) });
const C = (v) => ({ t: 'C', v });
const S = (v) => ({ t: 'S', bytes: enc.encode(v) });
const R = (bytes) => ({ t: 'R', bytes });

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Array property ('d' doubles or 'i' int32), zlib-compressed when that helps. */
async function arr(type, typed) {
  const raw = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
  let bytes = raw, encoding = 0;
  if (raw.byteLength > 512 && typeof CompressionStream === 'function') {
    const packed = await deflate(raw);
    if (packed.byteLength < raw.byteLength) { bytes = packed; encoding = 1; }
  }
  return { t: type, count: typed.length, encoding, bytes };
}

const node = (name, props = [], children = []) => ({ name: enc.encode(name), props, children });

function propSize(p) {
  switch (p.t) {
    case 'C': return 2;
    case 'I': return 5;
    case 'D': case 'L': return 9;
    case 'S': case 'R': return 5 + p.bytes.byteLength;
    default: return 13 + p.bytes.byteLength;
  }
}

function measure(n, isLast) {
  n.propsLen = n.props.reduce((s, p) => s + propSize(p), 0);
  let size = 13 + n.name.byteLength + n.propsLen;
  if (n.children.length) {
    n.children.forEach((c, i) => { size += measure(c, i === n.children.length - 1); });
    size += SENTINEL;
  } else if (!n.props.length && !isLast) {
    size += SENTINEL;
  }
  n.size = size;
  n.sentinel = n.children.length > 0 || (!n.props.length && !isLast);
  return size;
}

class Out {
  constructor() {
    this.parts = [];
    this.length = 0;
    this.buf = new Uint8Array(1 << 16);
    this.dv = new DataView(this.buf.buffer);
    this.pos = 0;
  }
  flush() {
    if (this.pos) this.parts.push(this.buf.slice(0, this.pos));
    this.pos = 0;
  }
  room(n) {
    if (this.pos + n > this.buf.length) this.flush();
  }
  u8(v) { this.room(1); this.buf[this.pos++] = v; this.length += 1; }
  u32(v) { this.room(4); this.dv.setUint32(this.pos, v, true); this.pos += 4; this.length += 4; }
  i32(v) { this.room(4); this.dv.setInt32(this.pos, v, true); this.pos += 4; this.length += 4; }
  f64(v) { this.room(8); this.dv.setFloat64(this.pos, v, true); this.pos += 8; this.length += 8; }
  i64(v) { this.room(8); this.dv.setBigInt64(this.pos, v, true); this.pos += 8; this.length += 8; }
  bytes(b) {
    if (b.byteLength > 4096) { this.flush(); this.parts.push(b); }
    else { this.room(b.byteLength); this.buf.set(b, this.pos); this.pos += b.byteLength; }
    this.length += b.byteLength;
  }
  zeros(n) { this.bytes(new Uint8Array(n)); }
}

function writeNode(out, n) {
  const end = out.length + n.size;
  out.u32(end);
  out.u32(n.props.length);
  out.u32(n.propsLen);
  out.u8(n.name.byteLength);
  out.bytes(n.name);
  for (const p of n.props) {
    out.u8(p.t.charCodeAt(0));
    switch (p.t) {
      case 'C': out.u8(p.v ? 1 : 0); break;
      case 'I': out.i32(p.v); break;
      case 'D': out.f64(p.v); break;
      case 'L': out.i64(p.v); break;
      case 'S': case 'R': out.u32(p.bytes.byteLength); out.bytes(p.bytes); break;
      default:
        out.u32(p.count); out.u32(p.encoding); out.u32(p.bytes.byteLength); out.bytes(p.bytes);
    }
  }
  for (const c of n.children) writeNode(out, c);
  if (n.sentinel) out.zeros(SENTINEL);
  if (out.length !== end) throw new Error('FBX writer: size mismatch in node ' + new TextDecoder().decode(n.name));
}

// ---- Properties70 helpers --------------------------------------------------------------------------------
const P = (name, type, label, flags, ...values) => node('P', [S(name), S(type), S(label), S(flags), ...values]);
const pInt = (name, v) => P(name, 'int', 'Integer', '', I(v));
const pEnum = (name, v) => P(name, 'enum', '', '', I(v));
const pBool = (name, v) => P(name, 'bool', '', '', I(v ? 1 : 0));
const pNumber = (name, v, flags = '') => P(name, flags ? 'Number' : 'double', flags ? '' : 'Number', flags, D(v));
const pString = (name, v) => P(name, 'KString', '', '', S(v));
const pColor = (name, c, flags = 'A') => P(name, 'Color', '', flags, D(c[0]), D(c[1]), D(c[2]));
const pColorRGB = (name, c) => P(name, 'ColorRGB', 'Color', '', D(c[0]), D(c[1]), D(c[2]));
const pTime = (name, v) => P(name, 'KTime', 'Time', '', L(v));
const pVec = (name, type, c) => P(name, type, '', 'A', D(c[0]), D(c[1]), D(c[2]));

const safeName = (s) => String(s).replace(/[^\w.\- ]+/g, '_').slice(0, 60) || 'Mapper';

/**
 * @returns {Promise<{ parts: Uint8Array[], byteLength: number }>}
 */
export async function buildFbx(scene, { join = true, name = 'Mapper' } = {}) {
  name = safeName(name);
  let nextId = 900000000n;
  const id = () => nextId++;
  const now = new Date();

  // Group primitives into FBX meshes: one for everything, or one per tile.
  const groups = join
    ? [{ name, prims: scene.objects.flatMap((o) => o.prims) }]
    : scene.objects.map((o) => ({ name: o.name, prims: o.prims }));

  const objects = [];
  const connections = [];
  const connect = (kind, child, parent, prop) =>
    connections.push(node('C', prop ? [S(kind), L(child), L(parent), S(prop)] : [S(kind), L(child), L(parent)]));

  // Materials, textures and embedded image data.
  const usedMaterials = new Set(groups.flatMap((g) => g.prims.map((p) => p.material)));
  const materialIds = new Map();
  let textureCount = 0;
  for (const mi of [...usedMaterials].sort((a, b) => a - b)) {
    const m = scene.materials[mi];
    const mid = id();
    materialIds.set(mi, mid);
    const color = m.color || [1, 1, 1, 1];
    objects.push(node('Material', [L(mid), S(m.name + SEP + 'Material'), S('')], [
      node('Version', [I(102)]),
      node('ShadingModel', [S('phong')]),
      node('MultiLayer', [I(0)]),
      node('Properties70', [], [
        pColor('DiffuseColor', color),
        pNumber('DiffuseFactor', 1, 'A'),
        pColor('AmbientColor', [0, 0, 0]),
        pColor('EmissiveColor', [0, 0, 0]),
        pNumber('EmissiveFactor', 0, 'A'),
        pColor('SpecularColor', [0, 0, 0]),
        pNumber('SpecularFactor', 0, 'A'),
        pNumber('Shininess', 0, 'A'),
        pNumber('ShininessExponent', 0, 'A'),
        pNumber('ReflectionFactor', 0, 'A'),
        pNumber('Opacity', 1, 'A'),
      ]),
    ]));
    if (m.image === null || m.image === undefined) continue;
    const img = scene.images[m.image];
    const tid = id(), vid = id();
    const texName = img.name.replace(/\.\w+$/, '');
    textureCount++;
    objects.push(node('Texture', [L(tid), S(texName + SEP + 'Texture'), S('')], [
      node('Type', [S('TextureVideoClip')]),
      node('Version', [I(202)]),
      node('TextureName', [S(texName + SEP + 'Texture')]),
      node('Properties70', [], [
        pEnum('CurrentTextureBlendMode', 0),
        pString('UVSet', 'UVMap'),
        pBool('UseMaterial', true),
        pEnum('WrapModeU', 1),
        pEnum('WrapModeV', 1),
      ]),
      node('Media', [S(texName + SEP + 'Video')]),
      node('FileName', [S(img.name)]),
      node('RelativeFilename', [S(img.name)]),
      node('ModelUVTranslation', [D(0), D(0)]),
      node('ModelUVScaling', [D(1), D(1)]),
      node('Texture_Alpha_Source', [S('None')]),
      node('Cropping', [I(0), I(0), I(0), I(0)]),
    ]));
    objects.push(node('Video', [L(vid), S(texName + SEP + 'Video'), S('Clip')], [
      node('Type', [S('Clip')]),
      node('Properties70', [], [P('Path', 'KString', 'XRefUrl', '', S(img.name))]),
      node('UseMipMap', [I(0)]),
      node('Filename', [S(img.name)]),
      node('RelativeFilename', [S(img.name)]),
      node('Content', [R(img.bytes)]),
    ]));
    connect('OP', tid, mid, 'DiffuseColor');
    connect('OO', vid, tid);
  }

  // Geometry and models.
  const modelConnections = [];
  for (const g of groups) {
    let nV = 0, nI = 0;
    for (const p of g.prims) { nV += p.pos.length / 3; nI += p.idx.length; }
    const vertices = new Float64Array(nV * 3);
    const uvs = new Float64Array(nV * 2);
    const polyIndex = new Int32Array(nI);
    const uvIndex = new Int32Array(nI);
    const localMaterials = [...new Set(g.prims.map((p) => p.material))];
    const single = localMaterials.length === 1;
    const polyMaterial = new Int32Array(single ? 1 : nI / 3);
    let vo = 0, io = 0;
    for (const p of g.prims) {
      const slot = localMaterials.indexOf(p.material);
      for (let i = 0; i < p.pos.length; i++) vertices[vo * 3 + i] = p.pos[i] * 100; // metres -> centimetres
      if (p.uv) {
        for (let i = 0; i < p.uv.length; i += 2) {
          uvs[vo * 2 + i] = p.uv[i];
          uvs[vo * 2 + i + 1] = 1 - p.uv[i + 1]; // glTF has V pointing down, FBX up
        }
      }
      for (let i = 0; i < p.idx.length; i += 3) {
        const a = p.idx[i] + vo, b = p.idx[i + 1] + vo, c = p.idx[i + 2] + vo;
        polyIndex[io + i] = a; polyIndex[io + i + 1] = b; polyIndex[io + i + 2] = -c - 1;
        uvIndex[io + i] = a; uvIndex[io + i + 1] = b; uvIndex[io + i + 2] = c;
        if (!single) polyMaterial[(io + i) / 3] = slot;
      }
      vo += p.pos.length / 3;
      io += p.idx.length;
    }

    const gid = id(), mid = id();
    objects.push(node('Geometry', [L(gid), S(g.name + SEP + 'Geometry'), S('Mesh')], [
      node('Properties70'),
      node('GeometryVersion', [I(124)]),
      node('Vertices', [await arr('d', vertices)]),
      node('PolygonVertexIndex', [await arr('i', polyIndex)]),
      node('LayerElementUV', [I(0)], [
        node('Version', [I(101)]),
        node('Name', [S('UVMap')]),
        node('MappingInformationType', [S('ByPolygonVertex')]),
        node('ReferenceInformationType', [S('IndexToDirect')]),
        node('UV', [await arr('d', uvs)]),
        node('UVIndex', [await arr('i', uvIndex)]),
      ]),
      node('LayerElementMaterial', [I(0)], [
        node('Version', [I(101)]),
        node('Name', [S('')]),
        node('MappingInformationType', [S(single ? 'AllSame' : 'ByPolygon')]),
        node('ReferenceInformationType', [S('IndexToDirect')]),
        node('Materials', [await arr('i', polyMaterial)]),
      ]),
      node('Layer', [I(0)], [
        node('Version', [I(100)]),
        node('LayerElement', [], [node('Type', [S('LayerElementUV')]), node('TypedIndex', [I(0)])]),
        node('LayerElement', [], [node('Type', [S('LayerElementMaterial')]), node('TypedIndex', [I(0)])]),
      ]),
    ]));
    objects.push(node('Model', [L(mid), S(g.name + SEP + 'Model'), S('Mesh')], [
      node('Version', [I(232)]),
      node('Properties70', [], [
        pVec('Lcl Translation', 'Lcl Translation', [0, 0, 0]),
        pVec('Lcl Rotation', 'Lcl Rotation', [0, 0, 0]),
        pVec('Lcl Scaling', 'Lcl Scaling', [1, 1, 1]),
        pInt('DefaultAttributeIndex', 0),
        pEnum('InheritType', 1),
      ]),
      node('MultiLayer', [I(0)]),
      node('MultiTake', [I(0)]),
      node('Shading', [C(true)]),
      node('Culling', [S('CullingOff')]),
    ]));
    modelConnections.push(node('C', [S('OO'), L(mid), L(0)]));
    modelConnections.push(node('C', [S('OO'), L(gid), L(mid)]));
    for (const mi of localMaterials) modelConnections.push(node('C', [S('OO'), L(materialIds.get(mi)), L(mid)]));
  }

  const creator = 'Mapper';
  const root = node('', [], [
    node('FBXHeaderExtension', [], [
      node('FBXHeaderVersion', [I(1003)]),
      node('FBXVersion', [I(VERSION)]),
      node('EncryptionType', [I(0)]),
      node('CreationTimeStamp', [], [
        node('Version', [I(1000)]),
        node('Year', [I(now.getFullYear())]),
        node('Month', [I(now.getMonth() + 1)]),
        node('Day', [I(now.getDate())]),
        node('Hour', [I(now.getHours())]),
        node('Minute', [I(now.getMinutes())]),
        node('Second', [I(now.getSeconds())]),
        node('Millisecond', [I(now.getMilliseconds())]),
      ]),
      node('Creator', [S(creator)]),
      node('SceneInfo', [S('GlobalInfo' + SEP + 'SceneInfo'), S('UserData')], [
        node('Type', [S('UserData')]),
        node('Version', [I(100)]),
        node('MetaData', [], [
          node('Version', [I(100)]),
          node('Title', [S(name)]),
          node('Subject', [S('')]),
          node('Author', [S('')]),
          node('Keywords', [S('')]),
          node('Revision', [S('')]),
          node('Comment', [S(scene.copyright ? 'Imagery: ' + scene.copyright : '')]),
        ]),
        node('Properties70', [], [
          P('DocumentUrl', 'KString', 'Url', '', S(name + '.fbx')),
          P('SrcDocumentUrl', 'KString', 'Url', '', S(name + '.fbx')),
          P('Original', 'Compound', '', ''),
          P('Original|ApplicationVendor', 'KString', '', '', S('Mapper')),
          P('Original|ApplicationName', 'KString', '', '', S('Mapper')),
          P('Original|ApplicationVersion', 'KString', '', '', S('1.0')),
          P('LastSaved', 'Compound', '', ''),
          P('LastSaved|ApplicationVendor', 'KString', '', '', S('Mapper')),
          P('LastSaved|ApplicationName', 'KString', '', '', S('Mapper')),
          P('LastSaved|ApplicationVersion', 'KString', '', '', S('1.0')),
        ]),
      ]),
    ]),
    node('FileId', [R(new Uint8Array(FILE_ID))]),
    node('CreationTime', [S('1970-01-01 10:00:00:000')]),
    node('Creator', [S(creator)]),
    node('GlobalSettings', [], [
      node('Version', [I(1000)]),
      node('Properties70', [], [
        pInt('UpAxis', 1),
        pInt('UpAxisSign', 1),
        pInt('FrontAxis', 2),
        pInt('FrontAxisSign', 1),
        pInt('CoordAxis', 0),
        pInt('CoordAxisSign', 1),
        pInt('OriginalUpAxis', 1),
        pInt('OriginalUpAxisSign', 1),
        pNumber('UnitScaleFactor', 1),
        pNumber('OriginalUnitScaleFactor', 1),
        pColorRGB('AmbientColor', [0, 0, 0]),
        pString('DefaultCamera', 'Producer Perspective'),
        pEnum('TimeMode', 11),
        pTime('TimeSpanStart', 0),
        pTime('TimeSpanStop', 46186158000),
        pNumber('CustomFrameRate', 24),
      ]),
    ]),
    node('Documents', [], [
      node('Count', [I(1)]),
      node('Document', [L(id()), S('Scene'), S('Scene')], [
        node('Properties70', [], [P('SourceObject', 'object', '', ''), pString('ActiveAnimStackName', '')]),
        node('RootNode', [L(0)]),
      ]),
    ]),
    node('References'),
    node('Definitions', [], [
      node('Version', [I(100)]),
      node('Count', [I(1 + groups.length * 2 + usedMaterials.size + textureCount * 2)]),
      node('ObjectType', [S('GlobalSettings')], [node('Count', [I(1)])]),
      node('ObjectType', [S('Model')], [node('Count', [I(groups.length)])]),
      node('ObjectType', [S('Geometry')], [node('Count', [I(groups.length)])]),
      node('ObjectType', [S('Material')], [node('Count', [I(usedMaterials.size)])]),
      ...(textureCount
        ? [
            node('ObjectType', [S('Texture')], [node('Count', [I(textureCount)])]),
            node('ObjectType', [S('Video')], [node('Count', [I(textureCount)])]),
          ]
        : []),
    ]),
    node('Objects', [], objects),
    node('Connections', [], [...modelConnections, ...connections]),
    node('Takes', [], [node('Current', [S('')])]),
  ]);

  // Top level: the root's children, a null record, then the fixed footer.
  let body = 0;
  root.children.forEach((c, i) => { body += measure(c, i === root.children.length - 1); });
  const out = new Out();
  out.bytes(new Uint8Array(HEAD_MAGIC));
  out.u32(VERSION);
  if (out.length + body + SENTINEL > 0xffffff00) {
    throw new Error('The model is larger than 4 GB, which this FBX version cannot hold. Export a smaller area.');
  }
  for (const c of root.children) writeNode(out, c);
  out.zeros(SENTINEL);
  out.bytes(new Uint8Array(FOOT_ID));
  out.zeros(4);
  let padLen = ((out.length + 15) & ~15) - out.length;
  if (padLen === 0) padLen = 16;
  out.zeros(padLen);
  out.u32(VERSION);
  out.zeros(120);
  out.bytes(new Uint8Array(FOOT_MAGIC));
  out.flush();
  return { parts: out.parts, byteLength: out.length };
}
