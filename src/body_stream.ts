type ByteStream = ReadableStream<Uint8Array<ArrayBuffer>>;

/** 可中止的流转发层。只取消当前源分支，不等待其他 clone 分支结束。 */
export function manageBody(source: ByteStream, onFinished: () => void = () => {}, readImmediately = false) {
    const reader = source.getReader();
    let finished = false;
    let cleaned = false;
    let controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
    let pending = readImmediately ? reader.read() : undefined;
    // 中止可能发生在下游首次 pull 之前，仍需接住预先开始的读取失败。
    pending?.catch(() => {});

    const finish = () => {
        if (cleaned) return;
        cleaned = true;
        try {
            reader.releaseLock();
        } catch {
            // 清理失败不应覆盖原始读取或中止错误。
        }
        try {
            onFinished();
        } catch {
            // 清理失败不应覆盖原始读取或中止错误。
        }
    };
    const cancelSource = (reason: unknown): Promise<void> => {
        let cancellation: Promise<void>;
        try {
            cancellation = reader.cancel(reason);
        } catch (error) {
            finish();
            return Promise.reject(error);
        }
        finish();
        return cancellation;
    };
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(value) { controller = value; },
        async pull() {
            try {
                const reading = pending ?? reader.read();
                pending = undefined;
                const result = await reading;
                if (finished) return;
                if (result.done) {
                    finished = true;
                    controller.close();
                    finish();
                } else {
                    controller.enqueue(result.value);
                }
            } catch (error) {
                if (finished) return;
                finished = true;
                try {
                    controller.error(error);
                } catch {
                    // 转发流清理失败不应掩盖原始读取错误。
                }
                finish();
            }
        },
        cancel(reason) {
            if (finished) return;
            finished = true;
            return cancelSource(reason);
        },
    }, { highWaterMark: 0 });

    return {
        stream,
        abort(reason: unknown) {
            if (finished) return;
            finished = true;
            try {
                controller.error(reason);
            } catch {
                // 已结束的转发流不应掩盖原始中止错误。
            }
            // 原生 tee 的 cancel Promise 可能等待兄弟分支，不能据此阻塞超时返回。
            void cancelSource(reason).catch(() => {});
        },
    };
}
