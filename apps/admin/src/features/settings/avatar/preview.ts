import type { Transform } from './transform'
export function drawCanvas(
  view: HTMLCanvasElement,
  src: ImageBitmap,
  { x, y, r, f, z, b, c, s }: Transform,
) {
  const ctx = view.getContext('2d')
  if (!ctx) {
    return
  }
  const scale = (7 * z) / Math.min(src.width, src.height)
  ctx.save()
  ctx.clearRect(0, 0, 1000, 1000)
  ctx.translate(500 + 700 * x, 500 + 700 * y)
  ctx.rotate((r * Math.PI) / 2)
  ctx.scale(f * scale, scale)
  ctx.filter = 'brightness(' + b + '%) contrast(' + c + '%) saturate(' + s + '%)'
  ctx.drawImage(src, -src.width / 2, -src.height / 2)
  ctx.restore()
}

export async function createPreview(view: HTMLCanvasElement, onLost: () => void) {
  if (!('gpu' in navigator)) {
    return
  }
  const adapter = await navigator.gpu.requestAdapter()
  const ctx = view.getContext('webgpu')
  if (!adapter || !ctx) {
    return
  }
  const d = await adapter.requestDevice(),
    fmt = navigator.gpu.getPreferredCanvasFormat()
  void d.lost.then(onLost)
  ctx.configure({ device: d, format: fmt, alphaMode: 'premultiplied' })
  const module = d.createShaderModule({
    code: `
struct Params { pos:vec2f, size:vec2f, rot:vec2f, flip:f32, bright:f32, contrast:f32, sat:f32 }
@group(0) @binding(0) var<uniform> p:Params;
@group(0) @binding(1) var img:texture_2d<f32>;
@group(0) @binding(2) var sm:sampler;
@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{
return vec4f(array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i],0,1);}
@fragment fn fs(@builtin(position) v:vec4f)->@location(0) vec4f{
let q=v.xy/1000.-.5-p.pos;
let uv=vec2f(dot(q,p.rot)*p.flip,dot(q,vec2f(-p.rot.y,p.rot.x)))/p.size+.5;
let t=textureSample(img,sm,uv);
if(any(uv<vec2f(0))||any(uv>vec2f(1))){return vec4f(0);}
let rgb=(t.rgb*p.bright-.5)*p.contrast+.5;
let l=dot(rgb,vec3f(.213,.715,.072));
return vec4f(clamp(mix(vec3f(l),rgb,p.sat),vec3f(0),vec3f(1))*t.a,t.a);}`,
  })
  const pipe = await d.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'vs' },
    fragment: { module, entryPoint: 'fs', targets: [{ format: fmt }] },
  })
  const buf = d.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    sam = d.createSampler({ magFilter: 'linear', minFilter: 'linear' })
  let tex: GPUTexture | undefined, bind: GPUBindGroup | undefined, last: ImageBitmap | undefined
  return {
    dispose: () => {
      tex?.destroy()
      d.destroy()
    },
    draw(src: ImageBitmap, state: Transform) {
      if (last !== src || !bind) {
        tex?.destroy()
        if (Math.max(src.width, src.height) > d.limits.maxTextureDimension2D) {
          return false
        }
        tex = d.createTexture({
          size: [src.width, src.height],
          format: 'rgba8unorm',
          usage:
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.RENDER_ATTACHMENT,
        })
        d.queue.copyExternalImageToTexture({ source: src }, { texture: tex }, [
          src.width,
          src.height,
        ])
        bind = d.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: buf } },
            { binding: 1, resource: tex.createView() },
            { binding: 2, resource: sam },
          ],
        })
        last = src
      }
      const { x, y, r, f, b, c, s } = state
      const scale = (0.7 * state.z) / 100 / Math.min(src.width, src.height)
      d.queue.writeBuffer(
        buf,
        0,
        new Float32Array([
          0.7 * x,
          0.7 * y,
          src.width * scale,
          src.height * scale,
          Math.cos((r * Math.PI) / 2),
          Math.sin((r * Math.PI) / 2),
          f,
          b / 100,
          c / 100,
          s / 100,
        ]),
      )
      const enc = d.createCommandEncoder(),
        pass = enc.beginRenderPass({
          colorAttachments: [
            {
              view: ctx.getCurrentTexture().createView(),
              clearValue: [0, 0, 0, 0],
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
        })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bind)
      pass.draw(3)
      pass.end()
      d.queue.submit([enc.finish()])
      return true
    },
  }
}
