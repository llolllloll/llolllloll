# Временный файл для сохранения нового кода
@dp.message(ReportState.waiting_photos, Command("done"))
async def finalize_report(m: Message, state: FSMContext):
    print("[DEBUG] Начало finalize_report")
    try:
        data = drafts.get(m.from_user.id)
        print(f"[DEBUG] Данные из черновика: {data}")
        
        if not data:
            await m.answer("⚠️ Данные не найдены. Начните заново: /report")
            await state.clear()
            return

        # Проверяем необходимые поля
        need_fields_ok = bool(all(k in data for k in ("category", "description", "address")))
        have_photos = bool(data.get("photos") and len(data["photos"]) > 0)
        
        print(f"[DEBUG] Проверка полей: need_fields_ok={need_fields_ok}, have_photos={have_photos}")
        
        if not need_fields_ok:
            await m.answer("⚠️ Не хватает данных. Убедитесь, что указали: категорию, описание и адрес. Начните заново: /report")
            await state.clear()
            return
            
        if not have_photos:
            await m.answer("⚠️ Нужна хотя бы одна фотография. Пришлите фото и затем снова отправьте /done")
            return

        # Сохраняем отчет
        data["event_time"] = datetime.utcnow()
        report_id = await save_report(m.from_user.id, data)
        print(f"[DEBUG] Отчет сохранен с ID: {report_id}")

        # Очищаем черновик
        if m.from_user.id in drafts:
            del drafts[m.from_user.id]

        # Отправляем в API если он настроен
        if API_BASE:
            try:
                print(f"[DEBUG] Отправка в API: {API_BASE}")
                # Конвертируем file_ids в URLs
                photo_file_ids = [p["file_id"] for p in data.get("photos", []) if isinstance(p, dict) and p.get("file_id")]
                photos_urls = []
                
                for fid in photo_file_ids:
                    try:
                        fobj = await bot.get_file(fid)
                        photos_urls.append(f"https://api.telegram.org/file/bot{BOT_TOKEN}/{fobj.file_path}")
                    except Exception as photo_err:
                        print(f"[DEBUG] Ошибка получения файла: {photo_err}")
                        photos_urls.append(fid)

                payload = {
                    "comment": data.get("description"),
                    "address": data.get("address"),
                    "category": data.get("category"),
                    "photos": photos_urls,
                    "via": "telegram",
                    "telegram": {
                        "user_id": int(m.from_user.id),
                        "username": getattr(m.from_user, 'username', None)
                    }
                }

                endpoint = API_BASE.rstrip('/') + '/api/reports'
                async with httpx.AsyncClient(timeout=30) as c:
                    r = await c.post(endpoint, json=payload)
                    r.raise_for_status()
                    print("[DEBUG] Успешно отправлено в API")
            except Exception as api_err:
                print(f"[DEBUG] Ошибка при отправке в API: {api_err}")
                # Не прерываем выполнение, так как отчет уже сохранен в локальной БД

        # Отправляем подтверждение пользователю
        await m.answer(
            "✅ Ваша заявка успешно отправлена на модерацию!\n"
            "Спасибо за бдительность.",
            reply_markup=main_kb
        )
        
        # Очищаем состояние
        await state.clear()
        print("[DEBUG] Завершение finalize_report успешно")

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