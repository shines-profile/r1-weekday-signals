# R1 Weekday Bot

Bot giao dịch theo chiến lược đã chốt: **SHORT khi funding chạm trần +0,01% lần đầu,
chỉ Thứ Hai–Thứ Tư (UTC), BTC + XRP, SL 2×ATR, TP 2R** — vào lệnh tại close của nến 1H
chứa mốc funding, đúng như backtest 365 ngày.

## Chạy paper (mặc định — không tiền thật, không cần API key)

```bash
node bot.mjs
```

Bot chạy liên tục qua WebSocket, tự tính tín hiệu tại mỗi nến 1H đóng cửa,
ghi tín hiệu vào `bot_signals.jsonl` và lệnh đã đóng vào `bot_trades.jsonl`.

## Chạy testnet trước khi live (khuyến nghị mạnh)

1. Đăng ký tài khoản tại https://testnet.binancefuture.com và lấy API key testnet.
2. Chạy:

```bash
BOT_ENV=testnet BOT_MODE=live CONFIRM_LIVE=YES_I_UNDERSTAND_RISK BINANCE_API_KEY=... BINANCE_API_SECRET=... RISK_PCT=0.01 LEVERAGE=3 node bot.mjs
```

## Chạy live mainnet (chỉ khi đã hiểu rủi ro)

1. Tạo API key trong Binance → API Management: bật **Futures trading**, **tắt quyền rút tiền (withdrawals)**,
   nên đặt whitelist IP của máy chạy bot.
2. Không bao giờ paste API key vào chat/git. Đặt biến môi trường trên máy chạy bot:

```powershell
$env:BOT_MODE="live"
$env:CONFIRM_LIVE="YES_I_UNDERSTAND_RISK"
$env:BINANCE_API_KEY="..."
$env:BINANCE_API_SECRET="..."
$env:RISK_PCT="0.01"   # rủi ro 1% vốn mỗi lệnh
$env:LEVERAGE="3"
node bot.mjs
```

## Cơ chế an toàn trong bot

- Mặc định PAPER. LIVE bắt buộc đủ 3 điều kiện trên, thiếu một là bot từ chối chạy.
- Mỗi coin tối đa 1 vị thế; đã có vị thế trên sàn thì không mở thêm.
- Khối lượng tính theo rủi ro % vốn chia khoảng cách tới SL, làm tròn xuống step của sàn;
  nếu nhỏ hơn minQty/minNotional của sàn thì **bỏ qua lệnh và ghi log** (điều này hay xảy ra với vốn rất nhỏ).
- Vào lệnh kèm sẵn SL (STOP_MARKET) và TP (TAKE_PROFIT_MARKET) reduceOnly trên sàn.
  Nếu đặt SL/TP thất bại sau khi đã vào lệnh, bot tự đóng lệnh bằng lệnh thị trường và ghi log lỗi.
- Bot chỉ SHORT theo tín hiệu; không tự đảo chiều, không tự tăng khối lượng.

## Dừng bot

Nhấn `Ctrl+C` trong cửa sổ đang chạy bot. Log tín hiệu/lệnh vẫn còn trong `bot_signals.jsonl` / `bot_trades.jsonl`.

## Cảnh báo

Backtest 365 ngày không bảo đảm tương lai. Chiến lược vẫn ở trạng thái PROVISIONAL:
chưa có mẫu forward độc lập đủ lớn. Đừng dùng tiền thật khi chưa chạy paper/testnet đủ lâu
và chưa hiểu rõ rủi ro thanh lý của đòn bẩy.
