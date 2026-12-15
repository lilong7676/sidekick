---
name: slack-desk
description: 在 Claude 桌面 app 里接 Slack（Sidekick 面板「设置 → 谁来处理 Slack」选了 Claude 桌面 app 时）。使用者说「开 Slack inbox」「在桌面接 Slack」时，开 Slack inbox 会话；接到 inbox 派来的 Slack 对话，或使用者贴了 Slack thread 链接让处理时，按 thread 会话处理。
---

# 在 Claude 桌面 app 里接 Slack

**先跑 `/Applications/Sidekick.app/Contents/Resources/bin/sidekick desk-guide`，照它做。** 它打印 Sidekick 的桌面用法：inbox、待命会话、thread 会话怎么挂等待、怎么交回复，跟着 Sidekick 的版本走。

下面是使用者自己的规则，和用法冲突时以这里为准。改完不用重启，下一个会话就用上。

## 决策口径

<!-- 写你的判断规则：哪些消息不用回，哪些可以代回、代做，哪些必须等你。 -->

没写之前：要承诺、要拍板、话题敏感、对外、没证据的，都先起草，等使用者确认。

## 红线

<!-- 绝不能代你说的话、绝不能代你做的事。 -->

## inbox 直接处理的对话

<!-- 可选。只是让你点一下就能办完的请求（比如 approve 一个 PR），写清怎么认、怎么做、做完回什么，inbox 就直接办，不另开会话。没有就删掉这一节。 -->

## 待命池

<!-- 可选。默认留 10 个空闲的待命会话；要别的数写在这里。 -->
