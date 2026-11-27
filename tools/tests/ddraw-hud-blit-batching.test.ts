/**
 * A HUD drawn as dozens of small BltFasts over a 3D frame, and the D3D7 draws under it.
 *
 * Three properties keep that cheap without changing what reaches the screen:
 *  - a CPU vertex conversion into a reused scratch returns exactly the draw's vertices, so a
 *    4-vertex draw uploads 256 bytes and not the scratch's whole capacity;
 *  - colour-key blits recorded into one encoder each get their own uniform slot, so they can
 *    share a submit instead of paying one each;
 *  - a queue-level write to a texture such a pending blit reads lands before the blit would,
 *    so it is reported to the listener the executor installs to submit the blits first.
 */
import { describe, expect, test } from "bun:test";
// Prime the module graph: ddraw/constants participates in an import cycle through
// core/com/com-memory → … → d3d/types (which reads constants at module scope).
import "../../src/worker/modules/ddraw/d3d/types";
import { VertexConverter, OUTPUT_VERTEX_BYTES } from "../../src/worker/backends/webgpu/ddraw/compute/vertex-converter";
import { ColorKeyBlitPipeline } from "../../src/worker/backends/webgpu/ddraw/colorkey-blit-pipeline";
import { setTextureWriteListener, uploadToGPUTexture } from "../../src/worker/modules/ddraw/gpu-texture-utils";
import { D3DFVF_XYZRHW, D3DFVF_DIFFUSE } from "../../src/worker/modules/ddraw/constants";

function stubGpuGlobals(): void {
    const g = globalThis as Record<string, unknown>;
    g.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
    g.GPUBufferUsage ??= { VERTEX: 32, STORAGE: 128, UNIFORM: 64, COPY_DST: 8, COPY_SRC: 4, MAP_READ: 1 };
    g.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
}

describe("CPU vertex conversion into a reused scratch", () => {
    test("returns exactly the draw's vertices, not the scratch capacity", () => {
        stubGpuGlobals();
        const device = {
            limits: { maxBufferSize: 8 << 20, maxStorageBufferBindingSize: 8 << 20, minUniformBufferOffsetAlignment: 256 },
            createBindGroupLayout: () => ({}), createBuffer: (d: GPUBufferDescriptor) => ({ size: d.size, destroy() {} }),
            createBindGroup: () => ({}), createShaderModule: () => ({}), createPipelineLayout: () => ({}),
            createComputePipeline: () => ({}),
        } as unknown as GPUDevice;
        const converter = new VertexConverter(device, { writeBuffer() {} } as unknown as GPUQueue);
        const fvf = D3DFVF_XYZRHW | D3DFVF_DIFFUSE;
        const memory = new Uint8Array(4 * 20);
        const scratch = new Uint8Array(1024 * OUTPUT_VERTEX_BYTES);

        const out = converter.convertSync(memory, 0, 4, fvf, scratch, 640, 480, 20);

        expect(out.byteLength).toBe(4 * OUTPUT_VERTEX_BYTES);
        expect(out.buffer).toBe(scratch.buffer);
    });
});

describe("colour-key blits sharing one encoder", () => {
    function makePipeline() {
        stubGpuGlobals();
        const writes: Array<{ buffer: unknown; offset: number; srcU0: number }> = [];
        const bound: Array<{ buffer: unknown; offset: number }> = [];
        let lastGroupBuffer: unknown = null;
        const device = {
            createShaderModule: () => ({}), createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}),
            createSampler: () => ({}), createRenderPipeline: () => ({}),
            createBuffer: (d: GPUBufferDescriptor) => ({ size: d.size, destroy() {} }),
            createBindGroup: (d: GPUBindGroupDescriptor) => {
                lastGroupBuffer = ((d.entries as GPUBindGroupEntry[])[0].resource as GPUBufferBinding).buffer;
                return { buffer: lastGroupBuffer };
            },
        } as unknown as GPUDevice;
        const queue = {
            writeBuffer: (buffer: unknown, offset: number, data: Float32Array) => {
                if (data instanceof Float32Array && data.length === 12) writes.push({ buffer, offset, srcU0: data[0] });
            },
        } as unknown as GPUQueue;
        const pipeline = new ColorKeyBlitPipeline(device, queue);
        const newEncoder = () => ({
            beginRenderPass: () => ({
                setPipeline() {}, setVertexBuffer() {}, setViewport() {}, setScissorRect() {}, draw() {}, end() {},
                setBindGroup: (_i: number, group: { buffer: unknown }, offsets: number[]) => bound.push({ buffer: group.buffer, offset: offsets[0] }),
            }),
        }) as unknown as GPUCommandEncoder;
        const blit = (encoder: GPUCommandEncoder, left: number) => pipeline.blit(encoder, {
            srcView: {} as GPUTextureView, srcWidth: 100, srcHeight: 10, dstView: {} as GPUTextureView,
            dstFormat: "bgra8unorm", dstWidth: 640, dstHeight: 480,
            srcRect: { left, top: 0, right: left + 10, bottom: 10 }, dstRect: { left: 0, top: 0, right: 10, bottom: 10 },
            colorKeyLow: { r: 0, g: 0, b: 0, a: 0 }, colorKeyHigh: { r: 0, g: 0, b: 0, a: 0 },
        });
        return { writes, bound, blit, newEncoder };
    }

    test("each blit in an encoder reads its own uniforms", () => {
        const { writes, bound, blit, newEncoder } = makePipeline();
        const encoder = newEncoder();
        for (let i = 0; i < 70; i++) blit(encoder, i);

        const slots = writes.map((w) => `${(w.buffer as object) === writes[0].buffer ? "a" : "b"}:${w.offset}`);
        expect(new Set(slots).size).toBe(70);
        // The slot each blit binds is the one its own parameters were written to.
        for (let i = 0; i < 70; i++) {
            expect(bound[i]).toEqual({ buffer: writes[i].buffer, offset: writes[i].offset });
            expect(writes[i].srcU0).toBeCloseTo(i / 100);
        }
    });

    test("a new encoder starts again from the first slot", () => {
        const { writes, blit, newEncoder } = makePipeline();
        const first = newEncoder();
        blit(first, 0);
        blit(first, 1);
        blit(newEncoder(), 2);
        expect(writes.map((w) => w.offset)).toEqual([0, 256, 0]);
        expect(writes[2].buffer).toBe(writes[0].buffer);
    });
});

describe("texture writes are reported", () => {
    test("an upload names the texture it overwrites before writing it", () => {
        stubGpuGlobals();
        const texture = {} as GPUTexture;
        const order: string[] = [];
        setTextureWriteListener((t) => order.push(t === texture ? "notified" : "other"));
        try {
            const queue = { writeTexture: () => order.push("written") } as unknown as GPUQueue;
            uploadToGPUTexture(queue, texture, new Uint8Array(4 * 4 * 4), 4, 4);
        } finally {
            setTextureWriteListener(null);
        }
        expect(order[0]).toBe("notified");
        expect(order).toContain("written");
    });
});
