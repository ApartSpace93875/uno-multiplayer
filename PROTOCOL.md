# UNO 多人版通信协议（前端唯一数据来源）

本文件是服务端 `server.js` / 规则引擎 `uno-engine.js` 与前端 `index.html` 之间的契约。
**前端只渲染，不做任何规则判断**：可出牌标记、当前回合、惩罚池、提示弹窗全部由服务端下发。

传输：WebSocket，JSON 文本帧。连接地址 `ws://<host>:<port>/ws`（路径任意，服务端均可）。
服务端也会用同一端口提供静态页面 `GET /`（即 `index.html`）。

## 1. 账号、会话与积分

- 玩家游戏前必须登录账号。连接建立后先发送 `register` / `login`（或断线重连时发送 `resume`），不能用匿名身份进入游戏。
- 登录成功后服务端返回 `auth { token, user }`，其中 `token` 是会话令牌（24 字节 hex），客户端存 `sessionStorage`；`user = { id, name, points, isBot }`，`id` 是账号 id。
- 掉线后 **30 秒内**可用同一 `token` 发送 `resume` 免登录恢复原会话、房间/座位/对局；超过 30 秒会话失效，必须重新登录。对局中掉线期间由 AI 托管座位，重连后归还。
- 主界面可以主动 `logout`；服务端会退出房间并销毁会话。
- 同一账号同时只允许一个在线会话：新登录会踢掉旧会话。
- 积分：初始 1000。每局结束后，败者按自己剩余手牌分扣分，胜者（2v2 为获胜队伍两人）平分这些分数，**单局总分变化为零和**。机器人账号同样计分。
- 机器人账号：服务端预置 10 个机器人账号（名字以“机器人”开头，例如 `机器人01`），不能登录、不能注册；同一机器人账号可以同时出现在多场对局中，每局 AI 从 10 个机器人中随机选取。
- 排行榜：全服（人类 + 机器人）按积分降序前 100 名。
- 玩家在任意时刻最多属于一个房间。房主离开（主动退出或断线且房内还有其他在线人类）时，随机一名在线人类成为新房主；房内没有其他在线人类时房间解散。

## 2. 客户端 → 服务端

所有消息都是 `{ "t": "<类型>", ... }`。失败时服务端回 `error`，不会抛异常。

| t | 字段 | 说明 |
|---|---|---|
| `register` | `username`, `password`, `verifyMessage?` | 注册并自动登录；IP/IP 段注册名额已满时需填写 `verifyMessage` 并等待管理员审批 |
| `login` | `username`, `password` | 登录 |
| `resume` | `token` | 30 秒内掉线/刷新后免登录恢复会话 |
| `logout` | — | 主动登出，回到登录界面 |
| `getLeaderboard` | — | 请求全服积分前 100 名 |
| `getOnlineUsers` | — | 获取在线玩家列表（组队邀请用，不含机器人） |
| `inviteTeammate` | `targetId` | 邀请一名在线玩家成为 2v2 排位队友（不能邀请机器人/游戏中的玩家） |
| `respondTeamInvite` | `inviteId`, `accept` | 接受/拒绝队友邀请 |
| `leaveDuo` | — | 解除当前队友关系 |
| `updateProfile` | `username` | 修改自己的用户名 |
| `changePassword` | `oldPassword`, `newPassword` | 修改自己的密码 |
| `deleteAccount` | `password` | 注销自己的账号（超级管理员不可注销） |
| `adminListUsers` | `search?` | 管理员：用户列表（含在线/封禁/角色） |
| `adminSetPoints` | `userId`, `points` | 管理员：设置用户积分 |
| `adminResetPassword` | `userId`, `newPassword` | 管理员：重置用户密码（找回密码） |
| `adminRenameUser` | `userId`, `username` | 管理员：修改用户名 |
| `adminSetBanned` | `userId`, `banned` | 管理员：封禁/解封用户 |
| `adminSetRole` | `userId`, `role` (`admin`/`user`) | 仅超级管理员：设置/取消管理员 |
| `adminListPendingRegistrations` | — | 管理员：待审批的注册申请列表 |
| `adminApproveRegistration` | `requestId` | 管理员：通过注册申请（申请者在线则自动登录） |
| `adminRejectRegistration` | `requestId`, `reason?` | 管理员：拒绝注册申请 |
| `adminBatchRegister` | `prefix`, `start`, `count`, `digits?`, `passwordMode` (`fixed`/`random`), `password?` | 仅超级管理员：批量注册账号 |
| `adminGetRegistrationPolicy` | — | 管理员：读取 IP 注册限制 |
| `adminSetRegistrationPolicy` | `limit`, `prefix` (`32`/`24`/`16`) | 仅超级管理员：设置每 IP/IP 段注册名额与分组 |
| `queue` | `gameMode` (`classic`/`happy`), `teamMode` (`solo`/`2v2`) | 进入排位匹配队列；2v2 若已组队则两人一起排队 |
| `cancelQueue` | — | 取消排位匹配 |
| `listRooms` | — | 请求大厅房间列表 |
| `createRoom` | `roomName?`, `mode` (`classic`/`happy`) | 创建房间，创建者成为房主并自动坐 0 号座位 |
| `joinRoom` | `roomId` | 进入房间，默认先成为观战者，由玩家自行点座位入座 |
| `leaveRoom` | — | 退出房间（房主退出会转移房主/解散） |
| `dissolveRoom` | — | 仅房主；解散整个房间，所有成员收到 `roomClosed` 并回到大厅/主界面 |
| `sit` | `seat` (0~3) | 入座/换到空位；若该座位是 AI 则交换；若该座位是其他人类，服务端向对方发 `swapRequest`，对方同意后才交换 |
| `stand` | — | 起身成为观战者（等待阶段可用） |
| `respondSwap` | `requestId`, `accept` | 回应换座请求 |
| `setMode` | `mode` (`classic`/`happy`) | 仅房主、等待阶段 |
| `setTeamMode` | `teamMode` (`solo`/`2v2`) | 仅房主、等待阶段；`2v2` 仅在 4 个座位坐满时可选 |
| `setRoomPoints` | `enabled` (bool) | 仅房主、等待阶段：本房间对局是否计入积分 |
| `addAI` | `seat` | 仅房主、等待阶段、座位为空；会随机选用一个机器人账号 |
| `removeAI` | `seat` | 仅房主、等待阶段、座位是 AI |
| `kick` | `targetId` | 仅房主；等待阶段移出房间；游戏中被踢者的座位由 AI 接管 |
| `transferHost` | `targetId` | 仅房主；把房主转让给房内其他在线成员（等待/对局中均可） |
| `start` | — | 仅房主、等待阶段；至少 2 个座位有人/AI |
| `play` | `cardId` | 出牌；若是黑色牌服务端会下发 `prompt.type=color` |
| `chooseColor` | `color` (`red`/`yellow`/`green`/`blue`) | 选色 |
| `draw` | — | 摸牌 |
| `drawnDecision` | `play` (bool) | 摸到可出的牌后：打出 / 保留 |
| `challenge` | `accept` (bool) | 是否质疑 +4 |
| `dumpDecision` | `confirm` (bool) | 同色全出确认 |
| `restart` | — | 仅房主，在上一局结算完成后用当前座位再开一局 |
| `ping` | — | 心跳，回 `pong` |

## 3. 服务端 → 客户端

| t | 内容 | 说明 |
|---|---|---|
| `auth` | `token`, `user:{id,name,points,isBot,role}` | 登录/注册/resume 成功；收到后进入主界面 |
| `authError` | `message`, `code?` | 登录/注册/resume 失败；`code='IP_LIMIT_NEEDS_APPROVAL'` 表示需要填写验证消息走审批 |
| `authPending` | `requestId`, `ipGroup`, `message` | 注册申请已提交，等待管理员审批 |
| `registrationRejected` | `reason` | 管理员拒绝了注册申请 |
| `loggedOut` | `reason?` | 主动登出/被封禁/账号注销；清空会话回登录页 |
| `profileUpdated` | `user` | 自己的资料（用户名/积分/角色）变化 |
| `lobby` | `rooms:[...]`, `you:{id,accountId,name,points,role,...}`, `queue`, `duo` | 主界面房间列表；`queue` 当前排位状态；`duo` 当前队友或 `null` |
| `duoStatus` | `duo`（对象或 `null`）, `reason?` | 组队状态变化（接受/解除/队友退出） |
| `teamInvite` | `inviteId`, `fromId`, `fromName`, `points` | 收到队友邀请（弹窗接受/拒绝） |
| `onlineUsers` | `users:[{accountId,name,points,role,inRoom,inGame,queued,inDuo}]`, `duo` | 在线玩家列表（组队用） |
| `adminUsers` | `entries:[{id,name,points,role,banned,online,isSelf}]`, `me` | 管理员用户列表 |
| `adminPendingRegistrations` | `entries:[{id,username,ip,group,message,createdAt}]` | 待审批注册申请 |
| `adminBatchResult` | `created:[{id,username,password,points}]`, `skipped:[{username,reason}]` | 批量注册结果（随机密码只在本次响应中出现） |
| `registrationPolicy` | `policy:{registrationIpLimit,registrationIpPrefix}` | 当前 IP 注册限制 |
| `leaderboard` | `entries:[{rank,id,name,points,isBot}]`, `you` | 全服积分前 100 |
| `queueStatus` | `status` (`queued`/`cancelled`), `gameMode`, `teamMode`, `waiting`, `secondsLeft`, `deadline` | 排位匹配状态；`queued` 时显示倒计时 |
| `rankedEnd` | `result`, `points:[...]`, `user`, `rooms:[...]` | 一局排位结束；展示结算与积分变化，然后回到排位界面 |
| `room` | `room`, `you` | 房间状态（等待阶段）；收到后显示房间界面 |
| `game` | `room`, `you`, `game` | 游戏状态；收到后显示游戏界面 |
| `error` | `message` | 操作失败提示（toast） |
| `toast` | `message`, `kind` (`info`/`success`/`warning`/`error`) | 提示 |
| `swapRequest` | `requestId`, `fromId`, `fromName`, `seat` | 有玩家请求和你换座位（仅被请求者收到） |
| `kicked` | `reason?` | 被房主踢出 |
| `roomClosed` | `reason` | 房间解散 |
| `pong` | — | 心跳 |

### 3.1 主界面 `lobby`

```json
{
  "t": "lobby",
  "you": {
    "id": "session-token",
    "accountId": "xiaoming",
    "name": "小明",
    "points": 1032,
    "role": "user",
    "isHost": false
  },
  "queue": null,
  "duo": null,
  "rooms": [
    {
      "id": "A3K9",
      "name": "小明的房间",
      "mode": "classic",
      "teamMode": "solo",
      "status": "waiting",
      "occupied": 2,
      "capacity": 4,
      "hostName": "小明",
      "spectators": 1
    }
  ]
}
```

`status`: `waiting`（等待中）/ `playing`（游戏中）。观战者可以从房间列表进入 `playing` 的房间观战。排位房间不会出现在列表里。

### 3.1.1 登录与账号

```json
// 客户端 → 服务端
{ "t": "register", "username": "小明", "password": "123456" }
{ "t": "login", "username": "小明", "password": "123456" }
{ "t": "resume", "token": "…" }
{ "t": "logout" }

// 服务端 → 客户端
{ "t": "auth", "token": "…", "user": { "id": "小明", "name": "小明", "points": 1000, "isBot": false } }
{ "t": "authError", "message": "用户名或密码错误" }
{ "t": "loggedOut", "reason": "已退出登录" }
```

登录成功后会立即收到 `lobby`（或在恢复中的 `room`/`game`）。令牌存 `sessionStorage`，刷新页面后自动 `resume`。

### 3.1.2 排行榜

```json
// C2S
{ "t": "getLeaderboard" }
// S2C
{
  "t": "leaderboard",
  "you": { "id": "小明", "points": 1000 },
  "entries": [
    { "rank": 1, "id": "机器人03", "name": "机器人03", "points": 1180, "isBot": true },
    { "rank": 2, "id": "小明", "name": "小明", "points": 1132, "isBot": false }
  ]
}
```

### 3.1.3 排位匹配

```json
// C2S
{ "t": "queue", "gameMode": "classic", "teamMode": "solo" }
{ "t": "cancelQueue" }
// S2C
{ "t": "queueStatus", "status": "queued", "gameMode": "classic", "teamMode": "solo",
  "waiting": 2, "secondsLeft": 7, "deadline": 1710000000000 }
{ "t": "queueStatus", "status": "cancelled" }
```

匹配规则：按 `(gameMode, teamMode)` 分队列，不同模式绝不混排；从队列开始计时 **10 秒**后成局。有人类优先使用人类，多于 4 人时从积分最接近的 4 人中成局；不足 4 人用随机机器人账号补足到 4 人。2v2 时按积分尽量平衡两队。匹配成功后直接收到 `game` 消息。

### 3.1.4 排位结束

```json
{
  "t": "rankedEnd",
  "result": {
    "winnerSeat": 2,
    "winnerName": "小明",
    "winningTeam": null,
    "scores": [ { "seat": 0, "name": "玩家2", "team": null, "score": 42 } ],
    "points": [
      { "seat": 2, "name": "小明", "accountId": "小明", "team": null, "isBot": false,
        "delta": 42, "pointsAfter": 1042 }
    ]
  },
  "points": [ "...同上 points..." ],
  "user": { "id": "小明", "name": "小明", "points": 1042 },
  "rooms": [ "...最新房间列表..." ]
}
```

收到后展示结算弹窗（含每人积分变化），关闭弹窗后停留在“排位”页。

### 3.1.5 2v2 组队邀请

```json
// C2S
{ "t": "getOnlineUsers" }
{ "t": "inviteTeammate", "targetId": "account-id" }
{ "t": "respondTeamInvite", "inviteId": "abc", "accept": true }
{ "t": "leaveDuo" }
// S2C
{ "t": "teamInvite", "inviteId": "abc", "fromId": "account-id", "fromName": "小明", "points": 1000 }
{ "t": "duoStatus", "duo": { "id": "d1", "leaderId": "account-id",
  "members": [ { "accountId": "id1", "name": "小明", "points": 1000 },
               { "accountId": "id2", "name": "小红", "points": 980 } ] }, "reason": "组队成功" }
{ "t": "onlineUsers", "users": [ { "accountId": "id2", "name": "小红", "points": 980,
  "role": "user", "inRoom": false, "inGame": false, "queued": false, "inDuo": false } ], "duo": null }
```

- 只能邀请在线人类玩家，不能邀请机器人；被邀请者不能处于游戏中。
- 接受后双方组成队伍；2v2 排队时两人作为一个整体进入队列，匹配时优先保持同队。
- 队友离线/登出/进入房间/切换单人排位会解除队伍。

### 3.1.6 个人设置与管理员

```json
// 个人设置
{ "t": "updateProfile", "username": "新名字" }
{ "t": "changePassword", "oldPassword": "123456", "newPassword": "abcdef" }
{ "t": "deleteAccount", "password": "123456" }
// 管理员
{ "t": "adminListUsers", "search": "" }
{ "t": "adminSetPoints", "userId": "id", "points": 1200 }
{ "t": "adminResetPassword", "userId": "id", "newPassword": "temp1234" }
{ "t": "adminRenameUser", "userId": "id", "username": "新名字" }
{ "t": "adminSetBanned", "userId": "id", "banned": true }
{ "t": "adminSetRole", "userId": "id", "role": "admin" }
// S2C
{ "t": "adminUsers", "entries": [ { "id": "id", "name": "小明", "points": 1000,
  "role": "user", "banned": false, "online": true, "isSelf": false } ],
  "me": { "id": "admin-id", "role": "admin" } }
```

- 角色：`user` / `admin` / `superadmin`；账号 `guzixi` 为超级管理员（首次启动自动创建，默认密码 `guzixi123`，可用环境变量 `SUPERADMIN_PASSWORD` 指定）。
- 管理员只能操作普通用户和自己；超级管理员可操作所有人（不能封禁/注销自己，不能修改超级管理员权限）。
- 被管理员改名/改积分的在线用户会收到 `profileUpdated`；被封禁的用户当前会话会收到 `loggedOut` 并断开。
- 用户注销账号必须验证密码，注销后账号数据删除，无法恢复。

### 3.1.7 IP 注册限制与注册审批

- 每个 IP 或 IP 段（超级管理员可设置分组为精确 IP、/24、/16，默认精确 IP）默认最多注册 **1** 个账号（超级管理员可设 0~20）。
- 超出名额时，注册请求必须携带 `verifyMessage`（2~200 字）：
  - 未携带：返回 `authError` 且 `code='IP_LIMIT_NEEDS_APPROVAL'`，客户端应提示填写验证消息。
  - 携带：服务端创建待审批申请并返回 `authPending`；管理员在管理页审批。
- 管理员通过后账号创建；若申请者连接仍在，会自动登录（收到 `auth`）。拒绝时申请者收到 `registrationRejected`。
- 超级管理员批量注册不占用 IP 名额；批量账号初始为普通用户。

### 3.1.8 超级管理员批量注册

```json
// C2S
{ "t": "adminBatchRegister", "prefix": "玩家", "start": 1, "count": 5,
  "digits": 3, "passwordMode": "random" }
{ "t": "adminBatchRegister", "prefix": "test", "start": 10, "count": 2,
  "digits": 2, "passwordMode": "fixed", "password": "abc12345" }
// S2C
{ "t": "adminBatchResult",
  "created": [ { "id": "...", "username": "玩家001", "password": "A2bC...", "points": 1000 } ],
  "skipped": [ { "username": "玩家002", "reason": "用户名已存在" } ] }
```

- 用户名 = `prefix + 补零编号`；`digits` 为补零位数（1~6），`count` 为 1~200。
- 随机密码为 10 位；固定密码需满足 4~32 位。密码明文仅在本次响应返回一次，请管理员自行保存。
- 批量注册账号不占用 IP 注册名额。

### 3.2 房间 `room`

```json
{
  "t": "room",
  "you": { "id": "token", "name": "小明" },
  "room": {
    "id": "A3K9",
    "name": "小明的房间",
    "hostId": "token",
    "hostName": "小明",
    "status": "waiting",
    "mode": "classic",
    "teamMode": "solo",
    "seats": [
      { "kind": "human", "id": "token", "name": "小明", "connected": true, "isHost": true, "isYou": true },
      null,
      { "kind": "ai", "id": "ai-1", "name": "电脑 1", "connected": true, "isHost": false, "isYou": false },
      null
    ],
    "spectators": [ { "id": "token2", "name": "小红", "isYou": false, "isHost": false } ],
    "you": { "seat": 0, "isHost": true, "isSpectator": false },
    "canStart": true,
    "lastResult": null
  }
}
```

- `seats[i]` 为 `null` 或座位对象；`seat` 即数组下标，0=下、1=左、2=上、3=右（相对房主视角的固定桌位，客户端按“自己”旋转布局，见第 5 节）。
- `teamMode` 为 `2v2` 时，队伍固定：座位 0/2 = A 队，座位 1/3 = B 队。
- 当坐满数 < 4 时服务端强制 `teamMode=solo`（“缺人强制单人/混战”）。
- `canStart`：房主能否点开始（≥2 个座位被占）。非房主也下发，便于展示提示。
- `lastResult`：上一局结算数据（结构同 `game.result`），用于房间内展示；没有则为 `null`。若房间关闭了积分，则其中没有 `points` 字段。
- `pointsEnabled`：仅房间模式有效，房主可设置本房间对局是否计入积分（排位房间恒为 `true`）。

### 3.3 游戏 `game`

```json
{
  "t": "game",
  "you": { "id": "session-token", "accountId": "xiaoming", "name": "小明", "points": 1000, "seat": 0, "isHost": true, "isSpectator": false },
  "room": { "id": "A3K9", "name": "小明的房间", "mode": "classic", "teamMode": "solo", "ranked": false },
  "game": {
    "phase": "playing",
    "mode": "classic",
    "teamMode": "solo",
    "players": [
      { "seat": 0, "id": "token", "name": "小明", "kind": "human", "online": true, "team": null, "cardCount": 7, "isYou": true },
      { "seat": 1, "id": "ai-1", "name": "电脑 1", "kind": "ai", "online": true, "team": null, "cardCount": 7, "isYou": false }
    ],
    "currentSeat": 0,
    "direction": 1,
    "currentColor": "red",
    "discard": { "id": "c1", "color": "red", "displayColor": "red", "type": "number", "value": 5 },
    "deckCount": 100,
    "basePenalty": 0,
    "jokerStack": 0,
    "pendingDraw": 0,
    "skippedSeat": null,
    "hand": [ { "id": "c2", "color": "blue", "displayColor": "blue", "type": "skip", "value": null } ],
    "playableCardIds": ["c2"],
    "canDraw": true,
    "prompt": null,
    "teammateSeat": null,
    "teammateHand": null,
    "revealAll": null,
    "countdown": null,
    "log": [ { "text": "游戏开始", "kind": "info", "time": 1710000000000 } ],
    "lastAction": "小明 出了 红5",
    "result": null
  }
}
```

字段说明：

- `revision`: 服务端状态序号，每次状态变化递增；客户端可用于去重/动画判断。
- `room.ranked`: `true` 表示这是排位对局（结算后回排位页），`false` 为房间对局。
- `phase`: `countdown`（开局倒数）/ `playing` / `scoring`（亮牌结算，约 3 秒）/ `over`。
- `players`: 仅包含本局实际参与的座位（2~4 个），按座位号升序；`team` 仅在 2v2 时为 `"A"`/`"B"`。
- `currentSeat`: 当前该行动的玩家座位号；`null` 表示结算中/结束。
- `direction`: `1` 顺时针（座位号递增方向）、`-1` 逆时针。
- `currentColor`: 当前有效颜色（黑色万能牌打出后为所选颜色）。
- `discard`: 弃牌堆顶牌，`null` 仅可能出现在倒数阶段。
- `basePenalty` / `jokerStack` 仅欢乐场有意义；`pendingDraw` 仅经典模式有意义（+2/+4 待摸牌数）。客户端按模式展示。
- `skippedSeat`: 刚被跳过的座位，用于显示 ⊘ 遮罩，短时间后变回 `null`。
- `hand`: **仅当前玩家自己**的手牌；观战者、非本人为 `null`。
- `playableCardIds`: 本人当前可出的牌 id；无手牌/非本人回合时为 `[]`。
- `canDraw`: 本人当前能否点摸牌堆。
- `prompt`: 本人当前需要做的选择；没有则为 `null`：
  - `{ "type": "color" }` 选择颜色（弹选色框）
  - `{ "type": "challenge", "text": "电脑1 对你使用了 +4！" }` 质疑确认框
  - `{ "type": "dump", "cards": [card...], "colorName": "红" }` 同色全出确认框（预览 `cards`）
  - `{ "type": "drawn", "card": card }` 摸到可出的牌，选择打出/保留
- `revealAll`: 观战者（`game.you.seat` 为 `null`）**全程**都会收到该字段，用于看到所有人的手牌；对局进入 `scoring`/`over` 阶段后所有玩家也会收到，形如 `[{ "seat": 0, "hand": [card...] }, ...]`；其他情况为 `null`。
- `teammateSeat` / `teammateHand`: 2v2 时队友座位与明牌手牌（仅队友本人收到）；否则 `null`。
- `countdown`: `phase=countdown` 时为剩余秒数（整数，3、2、1），其余为 `null`。
- `log`: 最近若干条消息（建议最多 30 条），`kind` ∈ `info/success/warning/error`。
- `result`: 结束时如下，否则 `null`：

```json
{
  "winnerSeat": 2,
  "winnerName": "电脑 2",
  "winningTeam": null,
  "scores": [
    { "seat": 0, "name": "小明", "team": null, "score": 42 }
  ],
  "reason": "出完所有牌",
  "points": [
    { "seat": 2, "name": "电脑 2", "accountId": "机器人02", "team": null, "isBot": true, "delta": 42, "pointsAfter": 1042 },
    { "seat": 0, "name": "小明", "accountId": "小明", "team": null, "isBot": false, "delta": -42, "pointsAfter": 958 }
  ]
}
```

2v2 时 `winningTeam` 为 `"A"`/`"B"`，`winnerSeat` 为最先出完牌的队友座位。`points` 是积分变化（零和），房间对局与排位对局都会下发；排位结束还会额外收到 `rankedEnd`。

### 3.4 卡牌对象

```json
{ "id": "k3j9x", "color": "red", "displayColor": "red", "type": "number", "value": 7 }
```

- `color`：`red` / `yellow` / `green` / `blue` / `black`（黑色牌为万能牌）。
- `displayColor`：万能牌被指定颜色后为所选颜色（仅展示用，可能等于 `color`）。
- `type`：`number` / `skip` / `reverse` / `draw2` / `wild` / `wild4` / `jokerBox` / `sameColorDump`。
- `value`：数字牌为 0~9，其余为 `null`。
- 显示符号：`skip`→⊘，`reverse`→⇄，`draw2`→+2，`wild`→★，`wild4`→+4，`jokerBox`→🤡，`sameColorDump`→⇊，数字牌显示数字。

## 4. 游戏规则（服务端权威，前端只需展示）

### 经典模式（classic）

- 牌堆：每色 0×1、1~9×2、跳过/反转/+2 各×2，万能×4、+4×4。
- 每人 7 张，翻开的起始牌不能是黑色。
- 出牌匹配颜色、数字或功能；黑色牌可随时出并指定颜色。
- 摸牌：无牌可出时可摸一张，摸到的牌可出则可选择打出或保留，否则回合结束。
- +2/+4：下家承担抽牌并跳过（经典模式不叠加）；+4 可被质疑：质疑成功则出 +4 者抽 4 张，质疑者正常行动；质疑失败质疑者抽 6 张并跳过；不质疑抽 4 张并跳过。
- 跳过、反转、+2、+4 均为功能牌；出完手牌者胜，最后一张是 +2/+4 时下家先补牌再结算。
- 结算展示各家手牌分值（数字牌=面值，功能牌=20，黑色牌=50）。

### 欢乐场（happy）

- 在经典牌堆基础上，每色 +2 张“同色全出”，黑色 +4 张小丑盒。
- 惩罚池：+2 使基础惩罚 +2；+4 使基础惩罚 +4（仅当此前基础惩罚为 0 时可被质疑）；小丑盒使层数 +1，结算时每层额外 +3 张。
- 回合开始时：若 +4 可质疑则下家先选择质疑；若基础惩罚 > 0 且下家没有惩罚牌（+2/+4，小丑局还需小丑盒），则自动结算并跳过；若小丑层数 > 0 且下家完全无牌可出，也自动结算。
- 摸牌接受惩罚：有惩罚池时点摸牌即结算给自己并跳过。
- 同色全出：必须与当前颜色相同、无惩罚池时才能出；打出全部同色手牌（含此牌），不触发这些牌的效果，之后正常换人。
- 欢乐场支持 +2/+4/小丑盒叠加（+2 后可接 +2/+4，+4 后只能接 +4，小丑盒后可接 +2/+4/小丑盒）。
- 其它（跳过、反转、出完结算）同经典。

### 2v2

- 房间模式：4 个座位坐满时由房主选择；排位模式：积分相近匹配后由服务端按积分平衡分队。
- 队伍固定为座位 0/2 为 A 队、1/3 为 B 队。
- 任意一队成员先出完手牌，该队获胜；结算展示各家手牌分。
- 队友手牌互相可见（服务端下发 `teammateHand`）。

### 积分与排位

- 每局结束：败者按剩余手牌分值扣积分（数字牌=面值，功能牌=20，黑色牌=50），胜者平分这些积分；2v2 中获胜队伍两人平分败方两人的手牌分之和，单局总变化为零。
- 房间对局与排位对局都结算积分；初始积分 1000，可为负数。
- 排位匹配：4 人一局。队列按 `(gameMode, teamMode)` 隔离；等待 10 秒后，人类优先、积分相近者优先成局；不足 4 人由机器人账号补齐。
- 机器人账号共 10 个，不能登录，可同时参与多局；每局随机选取。

## 5. 前端布局与“当前出牌指示环”

- 桌面固定 4 个方位：`0=下`、`1=左`、`2=上`、`3=右`（顺时针）。
- 每个客户端把自己的座位旋转到下方：
  - 观众没有座位，固定以座位 0 为下方参照。
  - 座位 `s` 在“我”的视角下的相对位置 `r = (s - mySeat + 4) % 4`，`r` 对应：0=下、1=左、2=上、3=右。
- 指示环由圆环 + 三角形指针组成，圆心与中央牌堆重合，指针沿环指向当前行动者：
  - 基准角度（三角形位于圆环正上方为 0°）：下=180°、左=270°、上=0°、右=90°。
  - 指针必须旋转到 `currentSeat` 对应的角度；`direction=1` 时顺时针转过去，`direction=-1` 时逆时针转过去（不要一律走最短路径，要体现出牌方向）。
  - 圆环/指针颜色 = `currentColor` 对应的颜色（红/黄/绿/蓝）。
  - 当前行动者座位牌高亮（金色光晕 + 名称高亮）；`skippedSeat` 显示 ⊘。
- 观战者：显示“观战中”，并通过 `revealAll` 看到所有人的手牌；仍能看到指示环、场上信息和结算亮牌。
- 移动端/窄屏：桌面、平板横竖屏、手机横竖屏均需可用。

## 6. 前端界面清单

1. **登录页**：服务器地址输入框（默认 `location.host`，页面由服务器提供时自动使用当前地址，也可手输 `192.168.x.x:3000`）、用户名、密码、登录/注册切换、错误提示、连接状态；注册时可选填“验证消息”（IP 注册名额满时必填）。提交后收到 `authPending` 显示“等待管理员审批”状态；收到 `auth` 自动进入主界面，收到 `registrationRejected` 允许重新填写。
2. **主界面（一级界面）**：顶部显示 UNO、当前用户名、积分、角色标记、**个人设置**、**登出** 按钮；导航栏包含 **排位 / 房间 / 排行榜 / 规则**，管理员额外看到 **管理** 标签（切换标签，不整页刷新）。
3. **排位页**：模式选择（单人/双人 × 经典/欢乐，共 4 种队列）、开始匹配/取消匹配、匹配状态与 10 秒倒计时、当前排队人数；2v2 时提供队友区块：显示当前队友/解除队友、在线玩家列表与“邀请”按钮，收到邀请时弹出接受/拒绝。匹配成功后直接进入对局。
4. **房间页**：房间列表（编号、名称、模式、人数 x/4、状态、观战人数）、刷新、创建房间（房名 + 经典/欢乐场）。点击进入等待中的房间；游戏中的房间可进入观战。
5. **排行榜页**：全服积分前 100 名表格（名次、玩家、积分、是否机器人），刷新按钮。
6. **规则页**：经典、欢乐场、2v2、积分、排位匹配、组队与管理员规则说明。
7. **个人设置弹窗**：修改用户名、修改密码（旧密码 + 新密码）、注销账户（输入密码确认）。
8. **管理页**（仅 admin/superadmin）：用户列表（搜索、在线/封禁/角色标记），操作：设置积分、重置密码、修改用户名、封禁/解封；超级管理员额外可设置/取消管理员。另含：
   - **注册审批**（所有管理员）：待审批注册申请列表（用户名、IP/段、验证消息），可通过/拒绝。
   - **批量注册**（仅超级管理员）：前缀、起始编号、数量、编号位数、初始密码（固定值或随机），结果表格展示账号与初始密码。
   - **注册限制**（仅超级管理员）：每 IP/段 注册名额、分组方式（精确 IP / /24 / /16）。
9. **房间/选座**：同原先；房主可切换“本房间是否积分”、转让房主、解散房间。
10. **对局**：同原先；结算弹窗额外展示本局每名玩家的 **积分变化** 与结算后积分（房间关闭积分时不显示）；排位对局结算后关闭弹窗回到排位页，房间对局关闭后回到房间。
11. **断线重连**：WebSocket 断开自动重连（退避），优先用会话 token `resume`；超过 30 秒或 `authError` 时回到登录页。被踢/房间解散回到主界面房间页。
12. **容错**：任何字段缺失都不能让页面报错；收到错误用 toast 展示；不要在前端校验牌是否可出（以 `playableCardIds` 为准）。

## 7. 样式

沿用原单机页面的视觉：紫色渐变背景、白色圆角卡片、UNO 卡牌配色与符号、金色当前玩家高亮、中文界面。允许重构布局，但整体风格保持一致。
