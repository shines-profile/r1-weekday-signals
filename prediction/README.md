# 5M-DP — Thu thập dữ liệu Binance Prediction BTC 5 phút

## Nguyên tắc dữ liệu (bắt buộc)

- **Nhãn thắng/thua chỉ từ giá của chính hợp đồng** (`startPrice`/`endPrice` trong
  market detail), đọc `variantData.priceFeedProvider` của từng vòng:
  khung 5/15 phút = `CHAINLINK`, khung 1 giờ/hằng ngày = `BINANCE` (spot).
- Feed Chainlink on-chain chỉ dùng để **đối chiếu và ước lượng giá hiện tại** cho mô hình —
  không bao giờ thay thế giá quyết toán của hợp đồng.
- Dữ liệu dự đoán lấy từ Binance Spot (xu hướng) và Futures (dòng tiền/vị thế);
  nhãn TIE chưa được coi là đã xác minh luật hòa.

## Chạy thu thập

Cần API key chỉ-đọc đặt trong biến môi trường của máy này (không gửi qua chat, không commit):

```powershell
$env:BINANCE_API_KEY="..."
$env:BINANCE_API_SECRET="..."
node collector.mjs
```

Collector poll mỗi 5 giây, ghi `prediction_snapshots.jsonl` (giá UP/DOWN, provider,
startPrice, phí, xác suất mô hình, edge sau phí) và `prediction_resolutions.jsonl`
(kết quả từng vòng đã quyết toán).

## Trạng thái chất lượng dữ liệu (mỗi snapshot/resolution)

- `VERIFIED` — đủ điều kiện vào tập đánh giá chính thức
- `INCOMPLETE` — thiếu giá token/startPrice, feed trễ >120 giây, hoặc nhãn TIE chưa xác minh luật
- `INVALID` — sai/nghỉ nguồn giá, mất provider, feed gián đoạn round hoặc timestamp bất thường

Chỉ dữ liệu `VERIFIED` mới được dùng ở các giai đoạn DP3 trở đi.

## Feed Chainlink trên BSC

BTC/USD: `0x264990fbd0A4796A3E3d8E37C4d5F87a3aCa5Ebf` (đã đối chiếu danh sách chính thức
của Chainlink cho BNB Chain; heartbeat 60s, 8 decimals). Có thể ghi đè bằng
`BSC_RPC` / `CHAINLINK_BSC_FEED` trong môi trường.

## Phạm vi tách biệt với dự án Futures

Thư mục `prediction/` là dự án **độc lập hoàn toàn** với bot Futures (Funding Fade)
ở thư mục gốc. Không áp dụng SL/TP, đòn bẩy, funding hay cách đánh Futures sang
Prediction: mỗi vòng chỉ có UP / DOWN / NO_TRADE, quyết toán tại kết thúc vòng theo
giá của hợp đồng. Kết quả backtest Futures không phải bằng chứng cho Prediction.

Các mô-đun trong `model.mjs` (DP2): M1 Order Flow Imbalance (Spot + Futures),
M2 Liquidity Absorption, M3 Momentum (10s/30s = null cho tới khi có dữ liệu tick),
M4 Volatility & Regime, M5 Probability & Pricing (`decide()`: chỉ giao dịch khi
edge sau phí vượt ngưỡng và dữ liệu VERIFIED). Chưa có giá token thật thì chưa
tính được edge kinh tế — đó là việc của DP3/DP5, không tối ưu mô hình ở giai đoạn này.
