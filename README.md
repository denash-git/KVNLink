# KVN Link

Веб-панель управления подключениями `sing-box-lx` для роутеров Keenetic с установленным Entware.

## Возможности

- **VPN-туннели**: VLESS (без Reality), AmneziaWG 3.1, Naive и SOCKS5. Интерфейсы `OpkgTun*` можно использовать в **HydraRoute Neo** для маршрутизации нужных доменов и сервисов.
- **Локальные SOCKS5-прокси**: публикация прокси на LAN-адресе роутера с привязкой к выбранному VPN.
- **Вход под учёткой роутера**: авторизация логином и паролем веб-интерфейса Keenetic.
- **Обновления из интерфейса**: проверка и установка новых версий **KVN Link** и ядра **sing-box-lx**.

## Требования

- Роутер **Keenetic** с установленным **Entware** (`/opt`) и SSH-доступом.
- Компонент KeeneticOS **«Модули ядра подсистемы Netfilter (Xtables-addons)»** (для `MASQUERADE` на туннельных интерфейсах).

## Установка

Подключитесь к Entware по SSH и выполните:

```sh
curl -Ls "https://raw.githubusercontent.com/denash-git/KVNLink/main/router/install.sh" | sh
```

*(Если в Entware ещё не установлен `curl`, предварительно выполните `opkg update && opkg install curl`.)*

Скрипт доставит недостающие пакеты (`jq`, `tar`, `ip-full`, при необходимости `lighttpd` с модулями), подключит панель к `lighttpd` на порт `2026`, установит ядро `sing-box-lx` (или обновит при наличии обычного `sing-box`) и выведет адрес для входа: `http://<IP-роутера>:2026`.

Если Entware уже содержит `lighttpd`, установщик сохраняет его основной порт и скрипт запуска. Для новой установки `lighttpd` он задаёт порт `2026` в `20-kvn-link-port.conf`, чтобы оставить порт `80` веб-интерфейсу роутера. При последующей установке NFQWS Web его файл `80-nfqws.conf` может переопределить основной порт. KVN Link продолжит слушать `2026`.

После перезапуска веб-сервера установщик проверяет ответ `/api/session`. Если панель недоступна, он завершает установку с ошибкой и откатывает файлы KVN Link. Пакеты Entware остаются установленными.

## Политики подключений Keenetic

Для направления устройств целиком через `OpkgTun*` используйте стандартные политики подключений Keenetic («Приоритеты подключений»). При настройке или смене `OpkgTun*` в политике KVN Link автоматически восстанавливает `MASQUERADE` и прописывает маршрут по умолчанию (`ip route default OpkgTunN !PolicyX`) через хук `/opt/etc/ndm/netfilter.d/99-kvn-link.sh`. При временном выключении подключения в панели интерфейс `OpkgTun*` сохраняется в Keenetic (чтобы не сбрасывались привязки политик) и удаляется только после удаления самого подключения и нажатия «Применить».

## Благодарность

- **SagerNet** — [SagerNet/sing-box](https://github.com/SagerNet/sing-box) — прокси-ядро `sing-box`.
- **Leadaxe** — [Leadaxe/sing-box-lx](https://github.com/Leadaxe/sing-box-lx) — форк `sing-box` с поддержкой XHTTP, AmneziaWG и сборками под Entware.
- **Ground-Zerro** — [Ground-Zerro/HydraRoute](https://github.com/Ground-Zerro/HydraRoute) — HydraRoute / HydraRoute Neo (маршрутизация через `OpkgTun` и концепция панели).
- **Entware** — [Entware/Entware](https://github.com/Entware/Entware) — пакетная среда для роутеров Keenetic.
