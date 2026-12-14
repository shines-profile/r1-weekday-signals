# 5M-DP Paper Bot — Binance Prediction BTC Up/Down 5 phút

Bot giấy (paper) cho thị trường Prediction BTC 5 phút. Đây là dự án **độc lập** với
bot Funding Fade Futures — không có SL/TP, đòn bẩy hay funding ở đây.

## Bot quyết định thế nào

Mỗi vòng 5 phút, bot ước lượng P(UP) từ khoảng cách giá hiện tại tới strike và biến động
còn lại của vòng, cộng các đặc trưng dòng lệnh/hấp thụ/momentum/biến động (M1–M4 trong
`model.mjs`), rồi so với giá mua thật (best ask) trừ phí:

- Edge UP đủ lớn → **UP** · Edge DOWN đủ lớn → **DOWN** · còn lại → **NO_TRADE**
- Dữ liệu thiếu/lỗi/chưa VERIFIED → **NO_TRADE** (không tự điền dữ liệu)

## Chạy bot

```powershell
cd D:\R1WeekdayBot\prediction
node bot.mjs
```

- **Không có API key:** bot chạy chế độ `SIMULATED` — giá thị trường được mô phỏng từ
  biến động 24h (ghi rõ trong từng bản ghi), underlying từ Chainlink on-chain/Spot.
- **Có API key chỉ-đọc** (`BINANCE_API_KEY`/`BINANCE_API_SECRET` đặt trong môi trường,
  không qua chat): bot lấy giá UP/DOWN thật từ order-book và vào lệnh giấy tại best ask.
- **LIVE hiện chưa được triển khai** (cần xác minh API đặt lệnh của Prediction trước):
  đặt `BOT_MODE=live` sẽ bị bot từ chối chạy với thông báo rõ ràng.

Mỗi lệnh giấy được ghi vào `paper_signals.jsonl` khi mở và `paper_trades.jsonl` khi
quyết toán theo giá hợp đồng. Lịch sử trên web chỉ gồm các lệnh bot tự tạo.

Tham số tùy chọn qua môi trường: `POLL_MS` (mặc định 5000), `EDGE_THRESHOLD` (mặc định 0.03).
