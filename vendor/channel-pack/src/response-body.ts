/**
 * 丢弃并取消尚未消费的 HTTP 响应体。
 *
 * Node 24 内置 undici 在未消费响应体且对端关闭连接时会触发
 * `Parser.finish()` 中的 `assert(!this.paused)` 导致宿主进程崩溃（#1243）。
 * 所有非 2xx 早退或忽略响应正文的请求都应调用本函数主动取消流。
 */
export async function discardResponseBody(response: Response | null | undefined): Promise<void> {
  try {
    if (response?.body && !response.body.locked) {
      await response.body.cancel()
    }
  } catch {
    // 清理路径不覆盖原始错误或打断控制流。
  }
}
