import { DEFAULT_TIMEOUT, validateTimeout, withTimeout } from './timer.js';
import { manageBody } from './body_stream.js';

type BodyReader = 'json' | 'text' | 'arrayBuffer' | 'blob' | 'bytes';
type Metadata = Pick<Response, 'ok' | 'status' | 'statusText' | 'url' | 'redirected' | 'type'>;
type ByteStream = ReadableStream<Uint8Array<ArrayBuffer>>;

/** 请求级生命周期：按消费者分支计数，全部分支结束后才移除 signal 监听。 */
class BodyLifecycle {
    readonly #signal: AbortSignal | undefined;
    readonly #onFinished: () => void;
    readonly #branches = new Set<BodyBranch>();
    #abortListener: (() => void) | undefined;
    #closed = false;

    constructor(signal: AbortSignal | undefined, onFinished: () => void) {
        this.#signal = signal;
        this.#onFinished = onFinished;
        if (signal !== undefined) {
            this.#abortListener = () => {
                const reason = signal.reason;
                for (const branch of [...this.#branches]) {
                    try {
                        branch.abort(reason);
                    } catch {
                        // 一个分支清理失败不应阻止其他分支接收中止。
                    }
                }
            };
            signal.addEventListener('abort', this.#abortListener, { once: true });
        }
    }

    add(branch: BodyBranch): void {
        this.#branches.add(branch);
        if (this.#signal?.aborted) {
            try {
                branch.abort(this.#signal.reason);
            } catch {
                // 中止清理失败不应阻止返回响应。
            }
        }
    }

    remove(branch: BodyBranch): void {
        if (!this.#branches.delete(branch)) return;
        if (this.#branches.size === 0) this.#finish();
    }

    #finish(): void {
        if (this.#closed) return;
        this.#closed = true;
        if (this.#abortListener !== undefined) {
            try {
                this.#signal?.removeEventListener('abort', this.#abortListener);
            } catch {
                // 清理失败不应覆盖原始错误。
            }
            this.#abortListener = undefined;
        }
        try {
            this.#onFinished();
        } catch {
            // 清理失败不应覆盖原始错误。
        }
    }
}

/** 单个消费者分支：独立包装可中止流，结束/取消/失败/超时/中止后从生命周期移除。 */
class BodyBranch {
    readonly #lifecycle: BodyLifecycle;
    readonly #managed: ReturnType<typeof manageBody>;
    #registered = true;

    constructor(source: ByteStream, lifecycle: BodyLifecycle, readImmediately = false) {
        this.#lifecycle = lifecycle;
        this.#managed = manageBody(source, () => {
            if (!this.#registered) return;
            this.#registered = false;
            this.#lifecycle.remove(this);
        }, readImmediately);
        lifecycle.add(this);
    }

    get stream(): ByteStream {
        return this.#managed.stream;
    }

    abort(reason: unknown): void {
        this.#managed.abort(reason);
    }

    /** 原生 clone 接管 tee 后，旧分支只作为上游转发层，不再计入消费者分支。 */
    detach(): void {
        if (!this.#registered) return;
        this.#registered = false;
        this.#lifecycle.remove(this);
    }
}

/** 显式委托 Response API，保留元数据及一次性读取行为，不要求原生身份。 */
export class ExtendedResponse implements Response {
    #response: Response;
    readonly #metadata: Metadata;
    readonly #headers: Headers;
    readonly #lifecycle: BodyLifecycle | undefined;
    #branch: BodyBranch | undefined;

    private constructor(
        response: Response,
        metadata: Metadata,
        headers: Headers,
        lifecycle?: BodyLifecycle,
        branch?: BodyBranch,
    ) {
        this.#response = response;
        this.#metadata = metadata;
        this.#headers = headers;
        this.#lifecycle = lifecycle;
        this.#branch = branch;
        for (const method of [
            'clone', 'json', 'text', 'arrayBuffer', 'blob', 'bytes', 'formData',
            'jsonWithTimeout', 'textWithTimeout', 'arrayBufferWithTimeout', 'blobWithTimeout', 'bytesWithTimeout',
        ] as const) {
            Object.defineProperty(this, method, {
                value: this[method].bind(this), configurable: true, writable: true,
            });
        }
    }

    /** 内部工厂：外部 signal 在响应体消费/取消前持续有效。 */
    static create(response: Response, signal?: AbortSignal, onFinished: () => void = () => {}): ExtendedResponse {
        const metadata: Metadata = {
            ok: response.ok, status: response.status, statusText: response.statusText,
            url: response.url, redirected: response.redirected, type: response.type,
        };
        if (response.body === null) {
            try {
                onFinished();
            } catch {
                // 清理失败不应阻止返回空响应。
            }
            return new ExtendedResponse(response, metadata, response.headers);
        }
        const lifecycle = new BodyLifecycle(signal, onFinished);
        const branch = new BodyBranch(response.body, lifecycle);
        // 此 Response 仅负责 body 和 headers，其他元数据仍来自原始响应。
        const internal = new Response(branch.stream, { headers: response.headers });
        return new ExtendedResponse(internal, metadata, internal.headers, lifecycle, branch);
    }

    get [Symbol.toStringTag](): string { return 'ExtendedResponse'; }
    get body(): ReadableStream<Uint8Array<ArrayBuffer>> | null { return this.#response.body; }
    get bodyUsed(): boolean { return this.#response.bodyUsed; }
    get headers(): Headers { return this.#headers; }
    get ok(): boolean { return this.#metadata.ok; }
    get status(): number { return this.#metadata.status; }
    get statusText(): string { return this.#metadata.statusText; }
    get url(): string { return this.#metadata.url; }
    get redirected(): boolean { return this.#metadata.redirected; }
    get type(): ResponseType { return this.#metadata.type; }

    clone(): ExtendedResponse {
        const source = this.#currentResponse();
        if (source.body === null) {
            const cloned = source.clone();
            return new ExtendedResponse(cloned, this.#metadata, cloned.headers);
        }
        const nativeClone = source.clone();
        const lifecycle = this.#lifecycle!;
        const oldBranch = this.#branch!;
        // 原生 clone 会把原响应内部 body 也替换为 tee 分支，两条分支都要接管。
        const originalBranch = new BodyBranch(source.body!, lifecycle);
        const cloneBranch = new BodyBranch(nativeClone.body!, lifecycle);
        oldBranch.detach();
        this.#response = new Response(originalBranch.stream, { headers: this.#headers });
        this.#branch = originalBranch;
        const cloneHeaders = nativeClone.headers;
        const cloneResponse = new Response(cloneBranch.stream, { headers: cloneHeaders });
        return new ExtendedResponse(cloneResponse, this.#metadata, cloneHeaders, lifecycle, cloneBranch);
    }

    /** 在 body 尚未消费时重建内部 Response，让 headers 对象的后续修改继续驱动 MIME/FormData 解析。 */
    #currentResponse(): Response {
        if (this.#response.body === null || this.#response.bodyUsed || this.#response.body.locked) {
            return this.#response;
        }
        const response = new Response(this.#response.body, { headers: this.#headers });
        this.#response = response;
        return response;
    }

    json(): Promise<any> { return this.#currentResponse().json(); }
    text(): Promise<string> { return this.#currentResponse().text(); }
    arrayBuffer(): Promise<ArrayBuffer> { return this.#currentResponse().arrayBuffer(); }
    blob(): Promise<Blob> { return this.#currentResponse().blob(); }
    bytes(): Promise<Uint8Array<ArrayBuffer>> { return this.#currentResponse().bytes(); }
    formData(): Promise<FormData> { return this.#currentResponse().formData(); }

    /** 整段响应体读取超时；0 关闭。仅取消当前 body 分支，不终止仍在使用的 clone。 */
    private async readWithTimeout<T>(method: BodyReader, readTimeoutMs: number, label: string): Promise<T> {
        validateTimeout(readTimeoutMs, 'readTimeoutMs');
        const read = this.#response[method] as (() => Promise<T>) | undefined;
        if (typeof read !== 'function') {
            throw new TypeError(`Response.${method}() is not supported by this runtime`);
        }
        if (readTimeoutMs === 0 || this.#response.body === null) {
            const response = this.#currentResponse();
            return (response[method] as () => Promise<T>).call(response);
        }
        if (this.bodyUsed || this.body!.locked) {
            throw new TypeError('Response body is already used or locked');
        }
        // 直接控制 reader，避免原生读取锁住 body 后无法取消；转换仍交给原生方法。
        const body = manageBody(this.body!, undefined, true);
        const response = new Response(body.stream, { headers: this.#headers });
        try {
            return await withTimeout(
                () => (response[method] as () => Promise<T>).call(response),
                readTimeoutMs,
                `${label} read timeout after ${readTimeoutMs}ms`,
                undefined,
                reason => body.abort(reason),
            );
        } catch (error) {
            try {
                body.abort(error);
            } catch {
                // 清理失败不应覆盖原始读取或中止错误。
            }
            throw error;
        }
    }

    jsonWithTimeout<T>(readTimeoutMs: number = DEFAULT_TIMEOUT): Promise<T> {
        return this.readWithTimeout<T>('json', readTimeoutMs, 'JSON');
    }
    textWithTimeout(readTimeoutMs: number = DEFAULT_TIMEOUT): Promise<string> {
        return this.readWithTimeout('text', readTimeoutMs, 'Text');
    }
    arrayBufferWithTimeout(readTimeoutMs: number = DEFAULT_TIMEOUT): Promise<ArrayBuffer> {
        return this.readWithTimeout('arrayBuffer', readTimeoutMs, 'ArrayBuffer');
    }
    blobWithTimeout(readTimeoutMs: number = DEFAULT_TIMEOUT): Promise<Blob> {
        return this.readWithTimeout('blob', readTimeoutMs, 'Blob');
    }
    bytesWithTimeout(readTimeoutMs: number = DEFAULT_TIMEOUT): Promise<Uint8Array<ArrayBuffer>> {
        return this.readWithTimeout('bytes', readTimeoutMs, 'Bytes');
    }
}
