# PTC 知识增强 · WeKnora

[![npm 版本](https://img.shields.io/npm/v/@shabahu/dsh-ptc-weknora)](https://www.npmjs.com/package/@shabahu/dsh-ptc-weknora) [![npm 每月下载量](https://img.shields.io/npm/dm/@shabahu/dsh-ptc-weknora)](https://www.npmjs.com/package/@shabahu/dsh-ptc-weknora) [![MIT 许可证](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**v0.2.17** · 在 DeepSeek Harness（DSH）中新增独立的「PTC 知识增强」模式，不替换原有 PTC 或默认模式。处理任务时先查 WeKnora、按相关性核对原文，再把经验证且值得复用的结论查重写回。只读、评审和计划任务不写库。

## 安装与配置

1. 在 DSH **插件 → 添加插件** 中输入 `@shabahu/dsh-ptc-weknora` 或本地源码目录的绝对路径，安装并启用。两种来源选一种；本地安装后不要移动目录。
2. 打开 **插件 → 已安装插件 → PTC 知识增强**，在详情页的 **WeKnora 连接** 中选择下表中的一种方式，修改后点 **保存配置**。
3. 按提示重启 DSH，在目标项目目录**新建会话**，选择 **PTC 知识增强**。桌面版和 Web 版的插件配置相互独立。

| 连接方式 | 需要填写 |
| --- | --- |
| 复用已有 MCP 服务（默认） | 填写 DSH 中已连接的服务名。使用 `weknora-zcode` 时无需改动。 |
| 直接连接 WeKnora | 填写完整的 Streamable HTTP MCP 地址、认证方式和调用超时。使用 Bearer 或 X-API-Key 时只填令牌本身，凭据由 DSH 单独保存。 |

插件不附带 WeKnora 服务或账号。地址不要包含凭据，优先使用 HTTPS。更换地址或认证方式需重新输入令牌；切换服务前先处理旧连接的待办。

**阅读预算**也在插件详情中设置，默认单篇 100 块、每个任务合计 300 块、原文请求合计 120 秒。达到限制后不再自动读下一页，由你决定是否继续。

## 验证与使用

首次使用可发送以下只读请求，把库名和关键词换成你有权查看的内容：

> 只读查询「代码知识库」里的“原文分页”，核对原文并列出标题和 knowledge_id。没有命中就直说，不改文件、不写库。

- 检索命中不要求一律通读。无关文档可说明理由后跳过，长文可只查相关段落与上下文，两者都不算全文已读。需要全文审查时请直接说明。
- 正常检索和写回不另发报告。可直接问「刚才查了哪些库？还有待核验命中或待写回记录吗？」
- 私密库访问和删除需要确认。项目归档需要「代码知识库」的写权限。不要将密钥或未授权的业务数据写入对话或知识库。
- 连接失败时检查 MCP 地址、服务名、认证和权限；只有明确同意才会离线继续。写回未确认时先核对原待办，避免重复创建。

## 开发与维护

DSH 兼容范围 `^0.3.0-rc.1 || ^0.4.0-rc.1`。已在 `0.3.0-rc.5`、`0.4.0-rc.1`、`0.4.0-rc.2` 和预览版 `0.4.1-alpha.1` 上测试。新版预设可接入宿主提供的电脑操作、只读 Cordis 检查和插件市场，不会自动开启权限。详见[知识流程与维护参考](docs/knowledge-flow.md#dsh-预设兼容性)。

```sh
node --test tests/*.test.js
# macOS：在 DSH 提供运行时环境变量的终端中执行，使用模拟知识库
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" tests/runtime-smoke.js
```

[GitHub 源码](https://github.com/Shaba-Roverhu/dsh-ptc-weknora) · [npm 包](https://www.npmjs.com/package/@shabahu/dsh-ptc-weknora)
