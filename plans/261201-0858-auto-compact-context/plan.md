# Tự nén ngữ cảnh khi phiên quá lớn

**Status:** Done · **Priority:** Medium

## Mục tiêu
Phiên của topic gần ngưỡng token thì tự tóm tắt ngữ cảnh cũ rồi làm tiếp, khỏi phải /new bằng tay, đỡ tốn token.

## Dữ kiện (đo trên Claude Code 2.1.332, model haiku)
- `/compact` gửi qua stdin stream-json chạy được: giữ nguyên session id, Claude vẫn nhớ nội dung sau khi nén.
- Có sẵn biến `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (tối thiểu 100k): Claude tự nén khi ngữ cảnh gần
  `window - 20k`, kể cả giữa một lượt dài nhiều tool. Đo với 100k: nén ở ~95k → 28k (chưa tính system prompt).
- Mỗi lần nén có dòng `{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"auto","pre_tokens":…,"post_tokens":…}}`.
- Tin `assistant` sau khi nén báo ngữ cảnh đã nhỏ lại: `🧠` tự đúng, không cần sửa.

## Thiết kế
- Dùng tính năng của Claude Code thay vì router tự gửi `/compact` giữa các lượt (không nén được giữa một việc dài).
- `config.ts`: `AUTO_COMPACT_TOKENS` (mặc định 200000, 0 = mặc định của Claude Code, dưới 100000 thì báo lỗi);
  `autoCompactEnv()` → `CLAUDE_CODE_AUTO_COMPACT_WINDOW` cho Claude của topic.
- `claude-stream-events.ts`: event `{ kind: 'compact', preTokens }`.
- `topic-claude-process.ts`: tiến trình ghi lại lần nén (thấy mọi event, kể cả khi chưa có lượt nào mở,
  ví dụ Claude tự làm tiếp và nén trước bước đầu); lượt đóng kế tiếp lấy nó → `TurnOutcome.compactedFrom`.
- `topic-turn.ts`: nén xong thì bỏ cỡ ngữ cảnh cũ (bị /stop ngay sau khi nén không ghi lại số trước khi nén).
- `session-size-warning.ts`: lượt có nén → số tin và cờ cảnh báo của phiên tính lại từ đầu;
  dòng "✅ Xong" thêm `(📦 đã tự nén từ 182k)`.

## Các bước
- [x] 1. Thử `/compact` và `CLAUDE_CODE_AUTO_COMPACT_WINDOW` trên Claude Code thật
- [x] 2. Config + truyền biến cho tiến trình Claude của topic
- [x] 3. Parse `compact_boundary`, đặt lại số liệu phiên, dòng tổng kết
- [x] 4. fake-claude (`COMPACT`, báo biến môi trường); test parse / config / router
- [x] 5. Typecheck + toàn bộ test; README, README.vi, .env.example, /guide
- [x] 6. Review: sửa nén lúc chưa có lượt mở bị bỏ sót, và cỡ ngữ cảnh cũ còn lại sau khi nén rồi bị /stop
  (2 test hồi quy, đã thấy hỏng trước khi sửa). 163/163 test qua.

- [x] 7. Sửa lỗi: nén mất 30 giây–2 phút mà Telegram không hiện gì (Claude tự làm tiếp rồi nén ngay thì chưa có cả tin 🔔).
  Claude Code báo `{"type":"system","subtype":"status","status":"compacting"}` lúc bắt đầu nén, lặp lại mỗi 30 giây, chỉ ở luồng chính
  (sub-agent có `onCompactEvent: undefined`). Router coi đó là Claude bắt đầu lượt và thêm dòng
  `📦 Phiên đầy: đang tự nén ngữ cảnh rồi làm tiếp` (một lần) vào tin tiến độ.

## Rủi ro
- Tên biến / định dạng `compact_boundary` có thể đổi giữa các bản Claude Code → parse mềm: thiếu thì chỉ mất dòng 📦, không lỗi.
- Bản tóm tắt có thể làm mất chi tiết nhỏ của các tin cũ (cách Claude Code vẫn làm khi đầy cửa sổ).
