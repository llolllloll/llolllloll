# -*- coding: utf-8 -*-
# aiogram 3.x + SQLAlchemy async + SQLite (aiosqlite)
# Кнопки-меню: Создать метку / Метки рядом / Моя статистика

import os
import re
import math
import asyncio
import json
from datetime import datetime
from pathlib import Path
from typing import Optional, List, Dict, Any

from aiogram import Bot, Dispatcher, F
from aiogram.enums import ParseMode
from aiogram.filters import Command
from aiogram.types import (
    Message, ReplyKeyboardMarkup, KeyboardButton,
    ReplyKeyboardRemove, InputMediaPhoto
)
from aiogram.fsm.storage.memory import MemoryStorage
from aiogram.fsm.state import StatesGroup, State
from aiogram.fsm.context import FSMContext
from dotenv import load_dotenv
import httpx

from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy import Integer, BigInteger, String, Text, Float, DateTime, select, func, text, Boolean

# ---------- env ----------
load_dotenv(dotenv_path=Path(__file__).with_name(".env"))
BOT_TOKEN = os.getenv("BOT_TOKEN")
API_BASE = (os.getenv("API_BASE") or "").rstrip("/")
DB_URL = os.getenv("DB_URL") or f"sqlite+aiosqlite:///{Path(__file__).with_name('crime_map_new.db')}"
_admins_raw = os.getenv("ADMIN_IDS", "") or ""
ADMINS: List[int] = [int(x) for x in re.findall(r"\d+", _admins_raw)]

if not BOT_TOKEN:
    raise SystemExit("❌ Missing BOT_TOKEN in .env file")

print("[BOOT] Parsed ADMINS:", ADMINS)
print("[BOOT] DB_URL:", DB_URL)

# Ensure UTF-8 output on Windows consoles (prevents UnicodeEncodeError for emoji)
import sys
try:
    # Python 3.7+ supports reconfigure
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    # Fallback: set PYTHONUTF8 env for subprocesses or ignore
    os.environ.setdefault('PYTHONUTF8', '1')

# ---------- Telegram ----------
try:
    # aiogram >=3.7 removed parse_mode arg; use DefaultBotProperties
    from aiogram.client.bot import DefaultBotProperties
    bot = Bot(BOT_TOKEN, default=DefaultBotProperties(parse_mode=ParseMode.HTML))
except Exception:
    # Fallback for older aiogram versions that accept parse_mode directly
    bot = Bot(BOT_TOKEN, parse_mode=ParseMode.HTML)

dp = Dispatcher(storage=MemoryStorage())

# ---------- SQLAlchemy ----------
class Base(DeclarativeBase): pass

class AppUser(Base):
    __tablename__ = "app_user"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    tg_user_id: Mapped[int] = mapped_column(BigInteger, unique=True, index=True)
    phone: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    selfie_url: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    verified_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

class Report(Base):
    __tablename__ = "report"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    tg_user_id: Mapped[int] = mapped_column(BigInteger, index=True)
    lat: Mapped[Optional[float]] = mapped_column(Float, nullable=True)  # Делаем координаты необязательными
    lon: Mapped[Optional[float]] = mapped_column(Float, nullable=True)  # Делаем координаты необязательными
    address: Mapped[Optional[str]] = mapped_column(Text, nullable=True)  # Адрес для модератора
    category: Mapped[str] = mapped_column(String(32))  # zakladchik|narko_graffiti|priton|overdose|other
    description: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    other_detail: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    photos_json: Mapped[str] = mapped_column(Text, default="[]")  # [{"file_id":"..."}]
    event_time: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    sent_to_api: Mapped[bool] = mapped_column(Boolean, default=False)

engine = create_async_engine(DB_URL, future=True, echo=True)  # Включаем вывод SQL
Session = async_sessionmaker(engine, expire_on_commit=False)

async def init_db():
    print("[DEBUG] Инициализация базы данных...")
    try:
        async with engine.begin() as conn:
            # Создаем таблицы (не удаляем существующие, чтобы сохранить данные)
            await conn.run_sync(Base.metadata.create_all)
            print("[DEBUG] Таблицы созданы/подтверждены")
            # Обновление схемы: если отсутствует столбец sent_to_api — пытаемся добавить (SQLite поддерживает ALTER TABLE ADD COLUMN)
            try:
                res = await conn.execute(text("PRAGMA table_info(report)"))
                cols = [row[1] for row in res.fetchall()]
                if 'sent_to_api' not in cols:
                    print('[DEBUG] Добавляем столбец sent_to_api в таблицу report')
                    await conn.execute(text("ALTER TABLE report ADD COLUMN sent_to_api BOOLEAN DEFAULT 0"))
                    print('[DEBUG] sent_to_api добавлен')
            except Exception as ex:
                print(f"[WARNING] Ошибка миграции схемы (sent_to_api): {ex}")
    except Exception as e:
        print(f"[ERROR] Ошибка при инициализации БД: {str(e)}")
        raise

# ---------- helpers ----------
async def geocode_address(address: str) -> tuple[float, float] | None:
    """Геокодирование адреса в координаты через Nominatim OSM"""
    try:
        async with httpx.AsyncClient() as client:
            response = await client.get(
                "https://nominatim.openstreetmap.org/search",
                params={
                    "q": address + ", Усть-Каменогорск",  # Добавляем город для уточнения
                    "format": "json",
                    "limit": 1
                },
                headers={"User-Agent": "CrimeMapBot/1.0"}
            )
            data = response.json()
            if data and len(data) > 0:
                return float(data[0]["lat"]), float(data[0]["lon"])
            return None
    except Exception as e:
        print(f"Ошибка геокодирования: {e}")
        return None

def _haversine_km(lat1, lon1, lat2, lon2):
    R = 6371.0
    phi1 = math.radians(lat1); phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlmb = math.radians(lon2 - lon1)
    a = math.sin(dphi/2)**2 + math.cos(phi1)*math.cos(phi2)*math.sin(dlmb/2)**2
    return 2*R*math.asin(math.sqrt(a))

async def get_user_by_tg(tg_id: int) -> Optional[AppUser]:
    async with Session() as s:
        res = await s.execute(select(AppUser).where(AppUser.tg_user_id == tg_id))
        return res.scalar_one_or_none()

async def upsert_user(tg_id: int, phone: Optional[str] = None, selfie_url: Optional[str] = None, verified: bool = False):
    async with Session() as s:
        res = await s.execute(select(AppUser).where(AppUser.tg_user_id == tg_id))
        user = res.scalar_one_or_none()
        now = datetime.utcnow()
        if not user:
            user = AppUser(tg_user_id=tg_id, created_at=now)
            s.add(user)
        if phone: user.phone = phone
        if selfie_url: user.selfie_url = selfie_url
        if verified: user.verified_at = now
        user.updated_at = now
        await s.commit()

async def is_verified(tg_id: int) -> bool:
    user = await get_user_by_tg(tg_id)
    return bool(user and user.verified_at)

async def save_report(tg_id: int, data: dict) -> int:
    print(f"[DEBUG] save_report начало. tg_id={tg_id}, data={data}")
    try:
        async with Session() as s:
            r = Report(
                tg_user_id=tg_id,
                lat=data.get("lat"),  # Координаты теперь необязательны
                lon=data.get("lon"),  # Координаты теперь необязательны
                address=data.get("address"),  # Адрес для модератора
                category=data["category"],
                description=data.get("description"),
                other_detail=data.get("other_detail"),
                photos_json=json.dumps(data.get("photos", []), ensure_ascii=False),
                event_time=data.get("event_time", datetime.utcnow()),
            )
            print(f"[DEBUG] save_report создан объект Report: {r.__dict__}")
            s.add(r)
            await s.commit()
            print(f"[DEBUG] save_report успешно сохранен с id={r.id}")
            return r.id
    except Exception as e:
        print(f"[ERROR] Ошибка в save_report: {str(e)}")
        raise  # Пробрасываем ошибку дальше для обработки в finalize_report

async def get_report_by_id(rep_id: int) -> Optional[Report]:
    async with Session() as s:
        res = await s.execute(select(Report).where(Report.id == rep_id))
        return res.scalar_one_or_none()

async def get_user_stats(tg_id: int):
    async with Session() as s:
        total_q = await s.execute(select(func.count(Report.id)).where(Report.tg_user_id == tg_id))
        total = total_q.scalar() or 0
        by_cat_q = await s.execute(
            select(Report.category, func.count(Report.id))
            .where(Report.tg_user_id == tg_id)
            .group_by(Report.category)
        )
        by_cat = dict(by_cat_q.all())
        last_q = await s.execute(select(func.max(Report.created_at)).where(Report.tg_user_id == tg_id))
        last = last_q.scalar()
        return total, by_cat, last

async def get_nearby_reports(lat: float, lon: float, radius_km: float = 1.0, limit: int = 20):
    async with Session() as s:
        res = await s.execute(select(Report).order_by(Report.id.desc()).limit(500))
        items = list(res.scalars())
    out = []
    for r in items:
        d = _haversine_km(lat, lon, r.lat, r.lon)
        if d <= radius_km:
            out.append((r, d))
        if len(out) >= limit:
            break
    out.sort(key=lambda x: x[1])
    return out


async def send_report_to_api(report_id: int) -> bool:
    """Try to send saved report to external API. Returns True on success."""
    if not API_BASE:
        print("[DEBUG] API_BASE not configured, skipping external send")
        return False

    # load report
    async with Session() as s:
        res = await s.execute(select(Report).where(Report.id == report_id))
        r = res.scalar_one_or_none()
        if not r:
            print(f"[WARNING] Report id={report_id} not found in DB")
            return False

        # build payload
        photos = []
        try:
            photos = json.loads(r.photos_json or "[]")
        except Exception:
            photos = []

        payload = {
            "comment": r.description or '',
            "address": r.address or '',
            "category": r.category,
            "photos": [p.get('file_id') if isinstance(p, dict) and p.get('file_id') else p for p in photos],
            "via": "telegram",
            "telegram": {
                "user_id": int(r.tg_user_id) if r.tg_user_id else None,
                "username": None
            }
        }

        # coords: try to use stored coords, else geocode
        if r.lat is not None and r.lon is not None:
            payload["lat"] = float(r.lat)
            payload["lng"] = float(r.lon)
        else:
            if r.address:
                geo = await geocode_address(r.address)
                if geo:
                    payload["lat"], payload["lng"] = geo[0], geo[1]
                    print(f"[DEBUG] Геокодирование для report {report_id}: {geo}")
                else:
                    print(f"[DEBUG] Не удалось геокодировать адрес для report {report_id} — отправляем без координат")
                    # allow sending without coords; server accepts reports without lat/lng and moderators will set them
                    pass
            else:
                print(f"[DEBUG] Нет координат и адреса для report {report_id}")
                return False

    # attempt send
    try:
        endpoint = API_BASE.rstrip('/') + '/api/reports'
        print(f"[DEBUG] Отправка в API endpoint={endpoint}")
        print(f"[DEBUG] Payload: {json.dumps(payload, ensure_ascii=False)}")
        async with httpx.AsyncClient(timeout=30) as c:
            rresp = await c.post(endpoint, json=payload)
            try:
                rresp.raise_for_status()
            except Exception:
                # Dump response text for debugging before raising to outer except
                try:
                    print(f"[DEBUG] Response status={rresp.status_code}, text={rresp.text}")
                except Exception:
                    pass
                raise
        # mark as sent
        async with Session() as s:
            rep = await s.get(Report, report_id)
            if rep:
                rep.sent_to_api = True
                await s.commit()
        print(f"[DEBUG] Report {report_id} successfully sent to external API")
        return True
    except Exception as e:
        print(f"[WARNING] Failed to send report {report_id} to API: {e}")
        return False


async def resend_unsent_loop(interval_sec: int = 300):
    """Background loop that retries sending unsent reports."""
    while True:
        try:
            async with Session() as s:
                res = await s.execute(select(Report).where(Report.sent_to_api == False).order_by(Report.id.asc()).limit(50))
                items = res.scalars().all()
            if items:
                print(f"[DEBUG] Found {len(items)} unsent reports, retrying...")
                for it in items:
                    await send_report_to_api(it.id)
            else:
                # print("[DEBUG] No unsent reports found")
                pass
        except Exception as e:
            print(f"[ERROR] resend_unsent_loop error: {e}")
        await asyncio.sleep(interval_sec)

# ---------- временное хранилище черновиков ----------
drafts: dict[int, dict] = {}

# ---------- клавиатуры ----------
contact_kb = ReplyKeyboardMarkup(
    keyboard=[[KeyboardButton(text="📱 Поделиться номером", request_contact=True)]],
    resize_keyboard=True, one_time_keyboard=True
)
location_kb = ReplyKeyboardMarkup(
    keyboard=[[KeyboardButton(text="📍 Отправить геолокацию", request_location=True)]],
    resize_keyboard=True, one_time_keyboard=True
)
cat_kb = ReplyKeyboardMarkup(
    keyboard=[
        [KeyboardButton(text="Закладчик"), KeyboardButton(text="Нарко-граффити")],
        [KeyboardButton(text="Притон"), KeyboardButton(text="Передозировка")],
        [KeyboardButton(text="Другое")]
    ],
    resize_keyboard=True, one_time_keyboard=True
)
main_kb = ReplyKeyboardMarkup(
    keyboard=[
        [KeyboardButton(text="📍 Создать метку")],
        [KeyboardButton(text="🗺 Метки рядом")],
        [KeyboardButton(text="📊 Моя статистика")],
    ],
    resize_keyboard=True
)

# ---------- FSM ----------
class VerifyState(StatesGroup):
    waiting_selfie = State()
    waiting_phone = State()

class ReportState(StatesGroup):
    waiting_address = State()  # Новое состояние для ввода адреса
    waiting_category = State()
    waiting_other_detail = State()
    waiting_description = State()
    waiting_photos = State()

class NearbyState(StatesGroup):
    waiting_location = State()

# ---------- сервисные команды ----------
@dp.message(Command("whoami"))
async def whoami(m: Message):
    await m.answer(
        f"Ваш ID: <code>{m.from_user.id}</code>\n"
        f"Admin: {'YES' if m.from_user.id in ADMINS else 'NO'}\n"
        f"ADMINS: {ADMINS}"
    )

@dp.message(Command("status"))
async def status_cmd(m: Message):
    await m.answer("✅ Вы верифицированы." if await is_verified(m.from_user.id) else "❌ Вы не верифицированы. Наберите /start.")

@dp.message(Command("menu"))
async def show_menu(m: Message):
    await m.answer("Главное меню:", reply_markup=main_kb)

# ---------- просмотр фото (только админы) ----------
@dp.message(Command("open"))
async def open_photos(m: Message):
    if m.from_user.id not in ADMINS:
        await m.answer("🚫 Эта команда доступна только модераторам.")
        return
    parts = (m.text or "").strip().split()
    if len(parts) < 2 or not parts[1].isdigit():
        await m.answer("Использование: /open <id> (пример: /open 1)")
        return
    rep = await get_report_by_id(int(parts[1]))
    if not rep:
        await m.answer("Такого отчёта нет.")
        return
    try:
        photos: List[Dict[str, Any]] = json.loads(rep.photos_json or "[]")
    except Exception:
        photos = []
    file_ids = [p["file_id"] for p in photos if isinstance(p, dict) and isinstance(p.get("file_id"), str)]
    if not file_ids:
        await m.answer("В отчёте нет доступных фото.")
        return
    if len(file_ids) == 1:
        await bot.send_photo(m.chat.id, file_ids[0])
    else:
        await bot.send_media_group(m.chat.id, [InputMediaPhoto(media=fid) for fid in file_ids[:10]])

# ---------- верификация ----------
@dp.message(Command("start"))
async def cmd_start(m: Message, state: FSMContext):
    if await is_verified(m.from_user.id):
        await m.answer("✅ Вы уже верифицированы.\nВыберите действие:", reply_markup=main_kb)
        return
    await upsert_user(m.from_user.id)
    await m.answer(
        "Разовая верификация:\n"
        "1️⃣ Пришлите селфи (фото лица)\n"
        "2️⃣ Поделитесь номером телефона кнопкой ниже."
    )
    await state.set_state(VerifyState.waiting_selfie)

@dp.message(VerifyState.waiting_selfie, F.photo)
async def got_selfie(m: Message, state: FSMContext):
    f = await bot.get_file(m.photo[-1].file_id)
    selfie_url = f"https://api.telegram.org/file/bot{BOT_TOKEN}/{f.file_path}"
    await state.update_data(selfie_url=selfie_url)
    await m.answer("📸 Селфи получено. Теперь поделитесь номером телефона:", reply_markup=contact_kb)
    await state.set_state(VerifyState.waiting_phone)

@dp.message(VerifyState.waiting_selfie)
async def need_selfie(m: Message):
    await m.answer("📷 Пришлите фото (селфи).")

@dp.message(VerifyState.waiting_phone, F.contact)
async def got_contact(m: Message, state: FSMContext):
    phone = m.contact.phone_number
    data = await state.get_data()
    selfie_url = data.get("selfie_url")
    if not selfie_url or not phone:
        await m.answer("Ошибка данных. Попробуйте /start заново.")
        await state.clear()
        return
    await upsert_user(m.from_user.id, phone=phone, selfie_url=selfie_url, verified=True)
    await state.clear()
    await m.answer("✅ Верификация успешна! Выберите действие:", reply_markup=main_kb)

@dp.message(VerifyState.waiting_phone)
async def need_contact(m: Message):
    await m.answer("Нажмите кнопку «📱 Поделиться номером».", reply_markup=contact_kb)

# ---------- меню-кнопки ----------
@dp.message(F.text == "📍 Создать метку")
async def btn_create_marker(m: Message, state: FSMContext):
    await report_start(m, state)

@dp.message(F.text == "📊 Моя статистика")
async def btn_my_stats(m: Message):
    total, by_cat, last = await get_user_stats(m.from_user.id)
    if total == 0:
        await m.answer("У вас пока нет меток.", reply_markup=main_kb)
        return
    names = {
        "zakladchik":"Закладчик",
        "narko_graffiti":"Нарко-граффити",
        "priton":"Притон",
        "overdose":"Передозировка",
        "other":"Другое"
    }
    lines = [f"📊 Ваша статистика", f"Всего меток: {total}"]
    if last: lines.append(f"Последняя: {last:%Y-%m-%d %H:%M}")
    if by_cat:
        lines.append("\nПо категориям:")
        for k, v in by_cat.items():
            lines.append(f"• {names.get(k,k)} — {v}")
    await m.answer("\n".join(lines), reply_markup=main_kb)

@dp.message(F.text == "🗺 Метки рядом")
async def btn_nearby(m: Message, state: FSMContext):
    await m.answer("Отправьте вашу геолокацию (радиус поиска ~1 км).", reply_markup=location_kb)
    await state.set_state(NearbyState.waiting_location)

@dp.message(NearbyState.waiting_location, F.location)
async def nearby_with_location(m: Message, state: FSMContext):
    lat, lon = m.location.latitude, m.location.longitude
    found = await get_nearby_reports(lat, lon, radius_km=1.0, limit=10)
    if not found:
        await m.answer("Рядом меток не найдено.", reply_markup=main_kb)
        await state.clear()
        return
    lines = ["Найдено рядом:"]
    for r, d in found:
        lines.append(f"• #{r.id} • {r.category} • {r.created_at:%d.%m %H:%M} • {d:.2f} км")
    lines.append("\n(Модераторы могут открыть фото: /open <id>)")
    await m.answer("\n".join(lines), reply_markup=main_kb)
    await state.clear()

@dp.message(NearbyState.waiting_location)
async def need_nearby_location(m: Message):
    await m.answer("Нажмите кнопку «📍 Отправить геолокацию».", reply_markup=location_kb)

# ---------- создание отчёта ----------
@dp.message(Command("report"))
async def report_start(m: Message, state: FSMContext):
    if not await is_verified(m.from_user.id):
        await m.answer("⚠️ Сначала пройдите верификацию: /start")
        return
    drafts[m.from_user.id] = {"photos": []}
    await m.answer(
        "📍 Укажите адрес места (например: 'улица Казахстан 75' или 'проспект Назарбаева 60')\n"
        "Пожалуйста, укажите адрес как можно точнее.",
        reply_markup=ReplyKeyboardRemove()
    )
    await state.set_state(ReportState.waiting_address)

@dp.message(ReportState.waiting_address)
async def got_address(m: Message, state: FSMContext):
    address = m.text.strip()
    if len(address) < 5:
        await m.answer("❌ Адрес слишком короткий. Пожалуйста, укажите более подробный адрес.")
        return
    
    # Сохраняем только адрес, координаты будет выставлять модератор
    drafts[m.from_user.id].update({
        "address": address
    })
    
    await m.answer("Выберите категорию:", reply_markup=cat_kb)
    await state.set_state(ReportState.waiting_category)

@dp.message(ReportState.waiting_category, F.text.in_(["Закладчик","Нарко-граффити","Притон","Передозировка","Другое"]))
async def got_category(m: Message, state: FSMContext):
    mapping = {
        "Закладчик": "zakladchik",
        "Нарко-граффити": "narko_graffiti",
        "Притон": "priton",
        "Передозировка": "overdose",
        "Другое": "other"
    }
    cat = mapping[m.text]
    drafts[m.from_user.id]["category"] = cat
    if cat == "other":
        await m.answer("Уточните (например: «проживание наркозависимых») и кратко опишите ситуацию.")
        await state.set_state(ReportState.waiting_other_detail)
    else:
        await m.answer("✏️ Коротко опишите ситуацию текстом.", reply_markup=ReplyKeyboardRemove())
        await state.set_state(ReportState.waiting_description)

@dp.message(ReportState.waiting_other_detail, F.text)
async def got_other_detail(m: Message, state: FSMContext):
    drafts[m.from_user.id]["other_detail"] = m.text.strip()
    await m.answer("✏️ Теперь добавьте краткое описание ситуации.", reply_markup=ReplyKeyboardRemove())
    await state.set_state(ReportState.waiting_description)

@dp.message(ReportState.waiting_category)
async def need_category(m: Message):
    await m.answer("Выберите категорию из клавиатуры.", reply_markup=cat_kb)

@dp.message(ReportState.waiting_description, F.text)
async def got_description(m: Message, state: FSMContext):
    drafts[m.from_user.id]["description"] = m.text.strip()
    await m.answer("📸 Пришлите фото (обязательно хотя бы одно). Когда закончите — отправьте /done.")
    await state.set_state(ReportState.waiting_photos)

@dp.message(ReportState.waiting_photos, F.photo)
async def got_photo(m: Message, state: FSMContext):
    file_id = m.photo[-1].file_id
    drafts[m.from_user.id].setdefault("photos", []).append({"file_id": file_id})
    await m.reply("Фото добавлено. Ещё — присылайте. Готово — /done")

@dp.message(ReportState.waiting_photos, Command("done"))
async def finalize_report(m: Message, state: FSMContext):
    try:
        print("[DEBUG] Начало finalize_report")
        # Получаем текущее состояние
        current_state = await state.get_state()
        print(f"[DEBUG] Текущее состояние: {current_state}")
        
        # Проверяем, что пользователь находится в нужном состоянии
        if current_state != ReportState.waiting_photos:
            await m.answer("⚠️ Неверное состояние. Начните заново: /report")
            await state.clear()
            return

        # Получаем данные черновика
        data = drafts.get(m.from_user.id)
        print(f"[DEBUG] Данные из черновика: {data}")
        
        if not data:
            await m.answer("⚠️ Данные не найдены. Начните заново: /report")
            await state.clear()
            if m.from_user.id in drafts:
                del drafts[m.from_user.id]
            return

        # Проверяем обязательные поля
        required_fields = ["category", "description", "address"]
        missing_fields = [field for field in required_fields if field not in data]
        if missing_fields:
            print(f"[DEBUG] Отсутствуют поля: {missing_fields}")
            await m.answer(
                "⚠️ Не хватает данных. Отсутствуют поля: " + 
                ", ".join(missing_fields) + 
                "\nНачните заново: /report"
            )
            await state.clear()
            if m.from_user.id in drafts:
                del drafts[m.from_user.id]
            return

        # Проверяем наличие фотографий
        photos = data.get("photos", [])
        if not photos:
            await m.answer("⚠️ Нужна хотя бы одна фотография. Пришлите фото и затем снова отправьте /done")
            return

        # Проверяем данные перед сохранением
        print(f"[DEBUG] Проверка данных перед сохранением:")
        print(f"[DEBUG] category: {data.get('category')}")
        print(f"[DEBUG] description: {data.get('description')}")
        print(f"[DEBUG] address: {data.get('address')}")
        print(f"[DEBUG] photos: {len(data.get('photos', []))} шт.")
        
        # Сохраняем отчет в локальную базу данных
        try:
            data["event_time"] = datetime.utcnow()
            print("[DEBUG] Подготовка к сохранению отчета...")
            report_id = await save_report(m.from_user.id, data)
            print(f"[DEBUG] Отчет успешно сохранен локально с ID: {report_id}")
            
            # Первое подтверждение пользователю после локального сохранения
            await m.answer("✅ Отчет сохранен локально. Отправляем в систему...")
            
        except Exception as e:
            error_msg = str(e)
            print(f"[ERROR] Ошибка при сохранении отчета локально: {error_msg}")
            await m.answer(
                "⚠️ Ошибка при сохранении отчета. Пожалуйста, попробуйте позже.\n"
                f"Подробности: {error_msg}"
            )
            await state.clear()
            if m.from_user.id in drafts:
                del drafts[m.from_user.id]
            return

        # Schedule background send to external API (worker will handle retries)
        try:
            asyncio.create_task(send_report_to_api(report_id))
            print(f"[DEBUG] Scheduled background send for report {report_id}")
        except Exception as e:
            print(f"[WARNING] Не удалось запланировать background send: {e}")

        # Очищаем состояние и черновик
        drafts.pop(m.from_user.id, None)
        await state.clear()
        
        # Отправляем подтверждение
        extra = f"\nУточнение: {data['other_detail']}" if data.get("other_detail") else ""
        await m.answer(
            "✅ Заявка принята, спасибо!\n"
            f"Категория: {data['category']}{extra}\n"
            f"Описание: {data['description']}",
            reply_markup=main_kb
        )
        
    except Exception as e:
        print(f"[ERROR] Ошибка при финализации отчета: {str(e)}")
        # В случае ошибки очищаем состояние и черновик
        if m.from_user.id in drafts:
            del drafts[m.from_user.id]
        await state.clear()
        await m.answer(
            "⚠️ Произошла ошибка при отправке заявки. Пожалуйста, попробуйте еще раз: /report",
            reply_markup=main_kb
        )

@dp.message(Command("done"))
async def done_wrong_state(m: Message):
    await m.answer("Чтобы завершить, сначала пришлите хотя бы одно фото. Затем отправьте /done.")

# ---------- fallback ----------
@dp.message()
async def fallback(m: Message):
    if not await is_verified(m.from_user.id):
        await m.answer("Чтобы пользоваться ботом, пройдите верификацию: /start")
    else:
        await m.answer("Команда не распознана. Используйте кнопки ниже или /menu")

# ---------- запуск ----------
async def main():
    print("[DEBUG] Начало инициализации...")
    # Инициализируем базу (создаст таблицы, если их нет) — НЕ удаляем данные
    await init_db()
    print("[DEBUG] База данных инициализирована")

    # Запускаем фоновый процесс повторной отправки несent-писем
    try:
        asyncio.create_task(resend_unsent_loop(300))
        print("[DEBUG] Background resend loop scheduled")
    except Exception as e:
        print(f"[WARNING] Не удалось запустить фоновой цикл повторной отправки: {e}")

    print("🤖 Бот запущен. Ожидаем сообщения...")
    await dp.start_polling(bot)

if __name__ == "__main__":
    # один раз:
    # python -m pip install aiogram==3.* python-dotenv httpx sqlalchemy aiosqlite
    asyncio.run(main())
