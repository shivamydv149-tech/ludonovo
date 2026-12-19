# LudoNova

Multiplayer Ludo with virtual coins. Backend (Node.js + SQLite) aur frontend (HTML/CSS/JS) ek hi project mein.
**Koi npm package install nahi karna padta** (sirf Node 22.13+ chahiye).

## Run karna

```bash
cd ludonova
ADMIN_MOBILES=9999999999 ADMIN_KEY=meri-lambi-secret-key npm start     # Windows PowerShell: $env:ADMIN_MOBILES="9999999999"; $env:ADMIN_KEY="meri-lambi-secret-key"; npm start
```

Browser mein kholo: http://localhost:3000

Test chalane ke liye: `npm test` (35 checks: signup/login, matchmaking, poora game, coins, referral, admin).

## Environment variables

| Name | Kaam |
|---|---|
| `PORT` | Server port (default 3000) |
| `ADMIN_MOBILES` | Comma separated mobile numbers jo admin hain, e.g. `9999999999,8888888888`. Is number se signup karo to Profile mein **Admin Panel** dikhega |
| `ADMIN_KEY` | Lamba secret password. Set ho to admin number se login ke baad bhi Admin Panel kholne ke liye ye key dalni padti hai. **Hamesha set karo** |
| `DB_PATH` | SQLite file ka path (default `data/ludonova.db`) |
| `TELEGRAM_URL` | Profile > Telegram button ka link |

## Kya-kya bana hai

- **Signup / Login**: mobile + username + password (min 8 chars, scrypt hash). OTP nahi.
- **Home**: profile pic (avatar), username, coin balance, game modes, bottom navigation.
- **Modes**: Classic, 25 Turn, 5 Min, Private Room (room code), plus free **Practice vs Bot**.
- **Coin tiers**: 10 se 5000. Balance kam ho to tier grey ho jata hai.
- **Matchmaking**: same mode + tier wale 2 players match hote hain. Entry coins match start hone par katte hain.
- **Game**: 2 player Ludo (dice server par roll hota hai, cheating nahi). Rules: 6 se token nikalta hai, 6 / capture / home par dobara roll, 3 sixes par turn gaya, star aur start squares safe, exact roll se home.
- **Winner**: dono ki entry milti hai (tier 10 par +10 coins profit). Draw par refund.
- **Wallet**: balance, transaction history, Add Coins (demo QR + request, admin approve karta hai).
- **Referral**: apna code, friends count, earnings. Referred friend match jeete to referrer ko uske profit ka **2%** (10 coins profit par 0.2 coin).
- **Profile**: avatar, user ID, match history, help center, telegram, settings, logout.
- **Admin**: users list, block/unblock, coins add, deposit requests approve/reject, activity log.
- **Safety**: inactive player 25 sec baad auto-play, 3 baar lagataar inactive to forfeit. Server restart par chalte hue matches ki entry refund ho jati hai.

## Jo maine decide kiya (tum badal sakte ho)

Ye numbers `server.js` ke upar `CONFIG` mein hain: signup bonus 100 coins, referral 2%, turn timer 25s, 25 turns, 5 minutes.
Spec mein "fractional reward rule" abhi define nahi tha, isliye coins andar `centicoins` (1 coin = 100) mein store hote hain taaki 0.2 coin exact rahe.

## Ye stack kyun (spec se alag)

Spec mein Express, Socket.IO aur bcrypt the. Is machine par packages install nahi ho sakte the, isliye same kaam Node ke built-in modules se kiya:

- Express ki jagah Node `http`
- Socket.IO ki jagah Server-Sent Events (server se live push) + normal POST requests
- bcryptjs ki jagah `crypto.scrypt`
- SQLite ke liye Node ka built-in `node:sqlite`

Chaho to baad mein Express/Socket.IO par shift kar sakte ho, game logic (`game.js`) alag hai aur waisa hi rahega.

## Deploy (Render)

1. Code GitHub par daalo.
2. Render > New Web Service > repo choose karo. Build command khali, Start command `npm start`.
3. Environment mein `NODE_VERSION=22` aur `ADMIN_MOBILES=...` daalo.
4. **Important**: Render free plan par disk reset ho jati hai, to users/coins ka SQLite data gayab ho jayega. Data rakhna hai to paid plan par Persistent Disk lagao aur `DB_PATH=/var/data/ludonova.db` set karo.

## Folder

```
server.js      API, database, wallet, matchmaking, live game
game.js        Ludo rules (pure logic)
public/        index.html, style.css, app.js (poora frontend)
test/e2e.js    automatic test
```

## Dhyan rakho

Coins virtual hain aur withdraw nahi hote. Agar kabhi real money deposit/withdrawal jodna ho, to India mein skill/real-money gaming ke legal aur tax rules alag aur sakht hain, pehle legal salah lena.
