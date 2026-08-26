# dsh-llm-extra-retry

给 DSH 模型请求失败瀑布(`agent/request-error`)追加一条独立恢复策略:
当提供方把失败归类为 `PI_AI_ERROR`(`dsh-llm-pi-ai` 对无法识别的上游错误
文本的兜底错误码,内建默认重试策略不覆盖)时,**等待 20 秒后自动重试一次**。

其他错误码一律通过 `next()` 放行,完全保持 `@deepseek-ai/dsh-llm-retry`
默认策略(5 次有界指数退避 0.5s→10s、10% jitter)的行为;两者通过各自的
policyKey 独立记账,互不干扰。请求取消或插件卸载会立刻中止等待中的退避。

## 安装(已在 `profiles/web` profile 中接线)

1. 本目录以 `link:` 依赖挂入 `profiles/web/package.json`;
2. `dsh.profile.bundles` 增加 `"dsh-llm-extra-retry"`;
3. `node_modules/dsh-llm-extra-retry` 为指向本目录的目录联接(junction);
4. 重启 DSH 生效。

调整等待时长或次数:改 `lib/index.js` 顶部的 `DELAY_MS` / `MAX_RETRIES`。
