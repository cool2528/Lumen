# Lumen Native 桌面试用包

这是本地试用版，应用标识为 `com.lumen.desktop.native`。常规版可以保留。试用版不会部署线上服务，两个原生传输开关首次启动时均关闭。请先用可重新获取的测试文件验证，再决定是否扩大试用范围。

## 核对与安装

`BUILDINFO.json` 记录两个仓库的完整提交号、平台、SDK 和安装包文件名。通过可信渠道确认校验清单来源，再用 `SHA256SUMS.txt` 核对下载。Windows 可用 `Get-FileHash -Algorithm SHA256 -LiteralPath '文件名'`，Linux 可在本目录执行 `sha256sum -c SHA256SUMS.txt`，macOS 使用 `shasum -a 256 -c SHA256SUMS.txt`。摘要用于核对文件内容，不能证明发布者身份。

只安装对应平台的 `Lumen Native_*.exe`、`.deb` 或 `.dmg`。Windows 需要 WebView2，Ubuntu 可用 `sudo apt install ./Lumen\ Native_*.deb`。安装客户端无需另装 SDK 或 Node.js。浏览器无需插件。

## 三端互传

1. 在两台桌面端打开「连接与外观设置 → 桌面直连 · 试用」，选「自动选择」并保存。
2. 第一台用「局域网」建立房间。让浏览器打开邀请链接，另一台桌面使用同一台服务器地址和房间号加入。若需填写服务器地址，选择「云端」后填邀请链接中的协议、主机和端口。
3. 每端各发一个文件，在另两端保存并核对内容。桌面之间首次建立 QUIC 通道时，通过当面或电话核对六位安全码，完全相同再确认。网页与桌面走 WebRTC。实际通道见「成员与链路」。
4. 用大文件试一次暂停、继续和断线重试。重试保留已送达成员的状态。请在离房前保存已收到的文件。

可选的设备信任仅在应用本次运行期间有效。任一端重启后需重新核对。可在「可信设备 · 本次运行」中撤销，下一次连接生效。

## 回退与反馈

关闭试用前先保存文件，再选「系统 WebView」并重新入房。若本机 WebView 缺少 WebRTC，可只开启「原生 WebRTC」。遇到身份确认失败请先核实对端，应用不会自动把文件上传到服务器。

记录操作系统、浏览器、网络类型、文件大小、各成员实际通道和失败阶段即可。请勿分享安全码、凭据、完整 SDP 或私人文件。

`Lumen-source.zip` 中的 `docs/native-transport.md` 提供构建与测试说明。`native-p2p-source.zip` 包含 NativeP2P、定制 libjuice 和构建脚本，配套 SDK 的 `share/sources/libdatachannel` 包含修改过的三个源文件。许可和上游版本见 `native-notices`。
