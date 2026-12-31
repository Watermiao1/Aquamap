《逃离塔科夫》的离线地图助手：**局内小地图 + 一键识物 + 日志识别任务**。

[![Build & Release (Windows)](https://github.com/Watermiao1/Aquamap/actions/workflows/build.yml/badge.svg)](https://github.com/Watermiao1/Aquamap/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![爱发电](https://img.shields.io/badge/%E7%88%B1%E5%8F%91%E7%94%B5-Water_miao-ff69b4?logo=ifdian&logoColor=white)](https://ifdian.net/a/Water_miao)

> **介绍视频与使用教程**：<https://www.bilibili.com/video/BV1g7sA6REkU>

> **疑难杂症与希望更新**：https://docs.qq.com/sheet/DSnpQcFdtZ1hiZW9M?tab=BB08J2

基于 [tarkov-offline-map](https://github.com/NepPure/tarkov-offline-map) 二次开发，原作者为NepPure

---

## 目录

- [上手三步](#上手三步)
- [主要功能](#主要功能)
  - [截图获取位置（F2）](#截图获取位置f2)
  - [一键识物（F3）](#一键识物f3)
  - [日志识别任务（自动）](#日志识别任务自动)
  - [截图添加任务（补录用）](#截图添加任务补录用)
  - [局内小地图](#局内小地图)
  - [任务线与定位](#任务线与定位)
  - [房间联机（可选）](#房间联机可选)
- [下载](#下载)
- [常用按键与小技巧](#常用按键与小技巧)
- [常见问题](#常见问题)
- [数据来源](#数据来源)
- [赞助](#赞助)
- [交流](#交流)
- [许可](#许可)

---

## 上手三步

1. 游戏图像设置改成**无边框**
2. 游戏里把**截图键设为 F2 并截图**
3. 第一次启动**以管理员身份运行**

<img width="692" height="42" alt="image" src="https://github.com/user-attachments/assets/62006450-92d1-43c6-a078-8d34d78ee8e7" />

第一次打开后看看软件下方状态栏是否与图片类似，正常就可以用了。如果不对，或者出现截图后不更新地图的情况，到设置里核对**游戏截图目录**和**日志目录**

<img width="661" height="234" alt="image" src="https://github.com/user-attachments/assets/ab259978-6f90-4ec3-8d9f-37cc4ea2decf" />

关于如何寻找这两个正确地址，见https://www.bilibili.com/video/BV1g7sA6REkU?t=58.2

## 主要功能

### 截图获取位置（F2）

将游戏内截图按键设置为F2，局内按F2后可获取你的位置与朝向

截图会自动清除

### 一键识物（F3）
<img width="1126" height="722" alt="image" src="https://github.com/user-attachments/assets/cbc461af-a19b-4acf-ab20-87b603a13e3b" />

游戏里按 **F3**，截取鼠标右上角那一块，告诉你这件东西值多少钱、有哪个任务要、藏身处哪一级需要它

结果会**跟着你的进度变**——任务做完了、藏身处升级了，同一件物品的结论就不同

**在任务栏勾掉完成的任务、在设置里填藏身处等级，需求才准**

### 日志识别任务（自动）

<img width="463" height="84" alt="image" src="https://github.com/user-attachments/assets/0bd6f9da-8feb-4041-a6f8-4fce0fe7366c" />

读取日志内任务通知，当你在商人界面接受、完成任务时更新，PVE/PVP/PVPS三个模式数据会分开存储

包含转生识别

### 截图添加任务（补录用）

**日志识别任务**万一失效（日志被清、换了档案），用这个补：截一张任务列表，一次性认出**已完成 / 已失败 / 进行中**的任务。

适合第一次使用时把已有进度一次性补进去。建议先按商人任务截（角色任务只能识别进行中）

### 局内小地图

- 实时显示你在图上的**位置和面朝方向**
- 位置靠**游戏截图**识别：游戏里按截图键（默认**F2**）截一张，软件就知道你在哪、朝哪
- 也能定时自动截图刷新（F4 开关，间隔可调，默认打开）
- 匹配开始时自动弹出

### 任务栏

左侧任务栏搜索任务 → 勾选 → 在地图上标出目标点，点开详情能看到中文任务说明和攻略截图。

上面还有任务线功能

### 房间联机

和队友互相看到位置与标注。

怎么配置、怎么用，看视频教程第 2 集：<https://www.bilibili.com/video/BV1g7sA6REkU/?p=2>

---

## 下载

到 [发行版](https://github.com/Watermiao1/Aquamap/releases/latest) 下载

- **解压到任意目录再运行**，双击里面的 `淼图-Aqua Map.exe`
- 你的配置、标注、任务进度都在 `Aquamap_data` 子目录里，更新不会动它

## 常用按键与小技巧

| 默认按键 | 作用 |
|---|---|
| **F3** | 识物（查价 / 任务需求 / 藏身处需求） |
| **F4** | 自动截图开关（定时刷新定位） |
| **F6** | 开 / 关小地图 |
| **F9** | 自动健身宏（长按触发） |

alt+左键，可以移动锁定状态下的小地图

alt+滚轮，可以缩放小地图自身大小

资料库的钥匙以及点击钥匙图标出来的的信息窗口，里面有钥匙的刷新位置（可能）与使用位置

长按右键0.5秒可以在图上标点

设置内把不需要的功能关闭，可以节约资源

图例图标最右侧有 0.5x,1x,2x,3x,4x 五种倍率

---

## 常见问题

首先看看软件下方状态栏是否与图片类似，如果不对，到设置里核对**游戏截图目录**和**日志目录**

<img width="767" height="47" alt="image" src="https://github.com/user-attachments/assets/c68acf1e-3597-4381-b60b-3231dfe4f68f" />

关于如何寻找这两个正确地址，见https://www.bilibili.com/video/BV1g7sA6REkU?t=58.2

<img width="661" height="234" alt="image" src="https://github.com/user-attachments/assets/ab259978-6f90-4ec3-8d9f-37cc4ea2decf" />

**其他问题：**

没找到截图目录 或者 显示polling：去游戏内截个图

截图后不更新位置：管理员模式打开试试

自动截图无法启用：被火绒等安全管家拦截，自己去查查



疑难杂症在线文档：https://docs.qq.com/sheet/DSnpQcFdtZ1hiZW9M?tab=BB08J2

---

## 数据来源

地图点位来自 [tarkov.dev](https://tarkov.dev)，任务说明、攻略与截图来自
[逃离塔科夫中文 Wiki](https://www.eftarkov.com)。都是离线快照，游戏大版本更新后需要重新抓取。

---

## 赞助

如果这个工具帮到了你，欢迎来[爱发电](https://ifdian.net/a/Water_miao)支持一下 ——

## 交流

QQ 群 **1048014387（1）** **686586628（2）** —— 最新版本、问题反馈都可以在群里说。

## 许可

[MIT](LICENSE)。原项目版权归 [NepPure](https://github.com/NepPure/tarkov-offline-map) 所有。

---

<details>
<summary>开发者文档</summary>

- [`docs/技术文档.md`](docs/技术文档.md) —— 原理、目录结构、联机细节、打包与 CI、数据更新流程
- [`AGENTS.md`](AGENTS.md) —— 改这个项目前先读：需求 → 改哪个文件的哪个函数
- [`HANDOFF.md`](HANDOFF.md) —— 历次改动的交接记录与踩坑
- [`CHANGELOG.md`](CHANGELOG.md) —— 版本更新日志

</details>
