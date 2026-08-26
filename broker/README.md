# Ribose 多频道 APNs Broker

这部分由 **Ribose App 发布者** 部署一次。朋友自己的 CC Hub 只使用独立频道 Token 调用它，既不接触 Apple `.p8`，也不能指定或读取其他频道的设备。

## 文件

- `server.cjs`：带 Bearer 鉴权的 `/native-push/v1/register` 与 `/native-push/v1/send`。
- `native-apns.cjs`：保存设备 Token，并按 `channel_id` 隔离后调用 Apple HTTP/2 APNs。
- `apns-config.example.json`：按环境和 Bundle ID 选择 Apple Team ID、Key ID 与 `.p8` 的示例。
- `apns-channels.example.json`：频道 ID 与频道 Token 的 SHA-256 映射示例。

## 配置

在私有数据目录中创建 `apns-config.json`、`apns-channels.json` 并放入 `.p8`。这些文件都不能提交 GitHub。`providers` 可以只配置 TestFlight 所需的 `production` 项；如果还要支持 Xcode 直装的开发构建，再添加 `sandbox` 项。Broker 会按照设备注册时的环境和 Bundle ID 选择正确密钥，不会把 production token 发给 sandbox APNs。

为每台朋友 Hub 生成不同 Token，并且只保存哈希：

```sh
openssl rand -hex 32
printf '%s' '上一步生成的Token' | shasum -a 256
```

把哈希写入 `apns-channels.json`，原始 Token 只私下交给对应 Hub。启动：

```sh
export APNS_DATA_DIR=/opt/ribose-apns-private
export APNS_ALLOWED_TOPICS=uk.satyricon.ribose
export APNS_BROKER_PORT=3600
node server.cjs
```

Broker 默认只监听 `127.0.0.1`。用 nginx 提供 HTTPS 反代，不要直接把明文 HTTP 暴露到公网。TestFlight 设备必须按 `production` 注册；Xcode 直接安装的开发构建使用 `sandbox`。如果配置里没有与设备环境及 Bundle ID 同时匹配的 provider，发送结果会明确返回 `NoProviderConfigured`，不会偷偷改走另一套 APNs 环境。

朋友 Hub 的配置参见仓库根目录 README 中的“Ribose 原生 APNs”一节。真实 `.p8`、频道 Token、配置 JSON 和 `apns-devices.json` 一律不要提交。
