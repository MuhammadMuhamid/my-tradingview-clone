import unicodedata, json, sys
def R(a,b,skip=()):
    return [chr(c) for c in range(a,b+1) if c not in skip]
def S(s):  # split string of emoji, keeping VS16
    out=[];i=0
    while i<len(s):
        ch=s[i]; i+=1
        if ch.isspace(): continue
        if i<len(s) and s[i]=='\ufe0f': ch+=s[i]; i+=1
        out.append(ch)
    return out
def ok(g):
    base=g.replace('\ufe0f','')
    try:
        for c in base: unicodedata.name(c)
        return True
    except ValueError: return False

cats=[]
cats.append(("markets","Markets","catMarkets", S("📈 📉 📊 💹 💰 💵 💴 💶 💷 💸 💳 🪙 🏦 💎 ⚖️ 🧮 🎯 🚀 🏁 🔔 ⏰ ⏳ 🛑 ⚠️ ✅ ❌ 🔥 💥 ⚡ 🐂 🐻 🐋 🦈 🐳 🌕 🧊 💡 📌 📍 📝 📅 🗓️ 🔍 🔒 🔓 👀 🤑 💯 ⭐")))
smile = R(0x1F600,0x1F637)+R(0x1F641,0x1F644)+R(0x1F910,0x1F915)+R(0x1F917,0x1F92F)+R(0x1F970,0x1F976)+S("🥸 🥺 🥹 🧐 🫠 🫡 🫢 🫣 🫤 🥱 🤠 🤡 🤥 🤫 🤭 🫨 😈 👿 👹 👺 💀 ☠️ 👻 👽 🤖 💩 😺 😸 😹 😻 😼 😽 🙀 😿 😾 ❤️ 🧡 💛 💚 💙 💜 🤎 🖤 🤍 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 💋 💢 💫 💦 💨 💬 💭 💤")
cats.append(("smileys","Smileys & emotion","catSmileys", smile))
people = S("👋 🤚 🖐️ ✋ 🖖 🫱 🫲 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 🖕 👇 ☝️ 🫵 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 🫶 👐 🤲 🤝 🙏 ✍️ 💅 🤳 💪 🦾 🦿 🦵 🦶 👂 🦻 👃 🧠 🫀 🫁 🦷 🦴 👁️ 👅 👄 👶 🧒 👦 👧 🧑 👱 👨 🧔 👩 🧓 👴 👵 🙍 🙎 🙅 🙆 💁 🙋 🧏 🙇 🤦 🤷 👮 🕵️ 💂 🥷 👷 🤴 👸 👳 👲 🧕 🤵 👰 🤰 👼 🎅 🤶 🦸 🦹 🧙 🧚 🧛 🧜 🧝 🧞 🧟 💆 💇 🚶 🧍 🧎 🏃 💃 🕺 👯 🧖 🧗 🤺 🏇 ⛷️ 🏂 🏌️ 🏄 🚣 🏊 ⛹️ 🏋️ 🚴 🚵 🤸 🤼 🤽 🤾 🤹 🧘 👣 👥 👤 🗣️")
cats.append(("gestures","People & gestures","catGestures", people))
animals = R(0x1F400,0x1F43C)+S("🐽 🐾 🦁 🦄 🦓 🦌 🦬 🦒 🦘 🦙 🦛 🦏 🦣 🦍 🦧 🦥 🦦 🦨 🦡 🦫 🦇 🦃 🦅 🦆 🦢 🦉 🦤 🦩 🦚 🦜 🪶 🦎 🦕 🦖 🦈 🦭 🦐 🦑 🦞 🦀 🪸 🦋 🐛 🪲 🦗 🪳 🕷️ 🕸️ 🦂 🦟 🪰 🪱 🦠 💐 🌸 💮 🏵️ 🌹 🥀 🌺 🌻 🌼 🌷 🪷 🌱 🪴 🌲 🌳 🌴 🌵 🌾 🌿 ☘️ 🍀 🍁 🍂 🍃 🍄 🪹 🪺")
cats.append(("animals","Animals & nature","catAnimals", animals))
food = R(0x1F345,0x1F37F,skip=(0x1F37D,))+R(0x1F950,0x1F96F)+S("🥐 🧀 🧁 🧂 🧃 🧄 🧅 🧆 🧇 🧈 🧉 🧊 🫐 🫑 🫒 🫓 🫔 🫕 🫖 🫗 🫘 🫙 🥄 🍽️ 🔪 🏺 🫚 🫛")
cats.append(("food","Food & drink","catFood", food))
travel = R(0x1F680,0x1F6C5,skip=(0x1F6AC,0x1F6AD,0x1F6AE,0x1F6AF,0x1F6B0,0x1F6B1,0x1F6B2,0x1F6B3,0x1F6B4,0x1F6B5,0x1F6B6,0x1F6B7,0x1F6B8,0x1F6B9,0x1F6BA,0x1F6BB,0x1F6BC,0x1F6BD,0x1F6BE,0x1F6BF,0x1F6C0,0x1F6C1,0x1F6C2,0x1F6C3,0x1F6C4,0x1F6C5)) + S("🚲 🛴 🛹 🛼 🛵 🏍️ 🛺 🛻 🛞 ✈️ 🛩️ 🛫 🛬 🪂 💺 🛰️ 🛸 ⛵ 🛶 🛥️ 🛳️ ⛴️ ⚓ 🪝 ⛽ 🚧 🌍 🌎 🌏 🌐 🗺️ 🧭 🏔️ ⛰️ 🌋 🗻 🏕️ 🏖️ 🏜️ 🏝️ 🏞️ 🏟️ 🏛️ 🏗️ 🧱 🏘️ 🏚️ 🏠 🏡 🏢 🏣 🏤 🏥 🏨 🏩 🏪 🏫 🏬 🏭 🏯 🏰 💒 🗼 🗽 ⛪ 🕌 🛕 🕍 ⛩️ 🕋 ⛲ ⛺ 🌁 🌃 🏙️ 🌄 🌅 🌆 🌇 🌉 🎠 🎡 🎢 🎪 ⌛ ⌚ ⏱️ ⏲️ 🕰️")
cats.append(("travel","Travel & places","catTravel", travel))
weather = R(0x1F311,0x1F31E)+S("☀️ ⭐ 🌟 🌠 🌌 ☁️ ⛅ ⛈️ 🌤️ 🌥️ 🌦️ 🌧️ 🌨️ 🌩️ 🌪️ 🌫️ 🌬️ 🌀 🌈 🌂 ☂️ ☔ ⛱️ ❄️ ☃️ ⛄ ☄️ 💧 🌊 🌡️ 🪐")
cats.append(("weather","Sky & weather","catWeather", weather))
acts = S("🎃 🎄 🎆 🎇 🧨 ✨ 🎈 🎉 🎊 🎋 🎍 🎎 🎏 🎐 🎑 🧧 🎀 🎁 🎗️ 🎟️ 🎫 🎖️ 🏆 🏅 🥇 🥈 🥉 ⚽ ⚾ 🥎 🏀 🏐 🏈 🏉 🎾 🥏 🎳 🏏 🏑 🏒 🥍 🏓 🏸 🥊 🥋 🥅 ⛳ ⛸️ 🎣 🤿 🎽 🎿 🛷 🥌 🪀 🪁 🎱 🔮 🪄 🎮 🕹️ 🎰 🎲 🧩 🧸 🪅 🪩 🪆 ♠️ ♥️ ♦️ ♣️ ♟️ 🃏 🀄 🎴 🎭 🖼️ 🎨 🧵 🪡 🧶 🪢 🎵 🎶 🎤 🎧 🎷 🎸 🎹 🎺 🎻 🥁 🪘")
cats.append(("activities","Activities","catActivities", acts))
objs = S("👓 🕶️ 🥽 🥼 🦺 👔 👕 👖 🧣 🧤 🧥 🧦 👗 👘 👙 👛 👜 👝 🛍️ 🎒 👞 👟 🥾 🥿 👠 👡 👢 👑 👒 🎩 🎓 🧢 🪖 ⛑️ 💄 💍 📱 📲 ☎️ 📞 📟 📠 🔋 🪫 🔌 💻 🖥️ 🖨️ ⌨️ 🖱️ 🖲️ 💽 💾 💿 📀 🎥 🎞️ 📽️ 📺 📷 📸 📹 📼 📻 🎙️ 🎚️ 🎛️ 📡 🔦 🕯️ 🪔 🏮 📔 📕 📖 📗 📘 📙 📚 📓 📒 📃 📜 📄 📰 🗞️ 📑 🔖 🏷️ ✉️ 📧 📨 📩 📤 📥 📦 📫 📪 📬 📭 📮 🗳️ ✏️ ✒️ 🖋️ 🖊️ 🖌️ 🖍️ 💼 📁 📂 🗂️ 📆 🗒️ 📇 📋 📎 🖇️ 📏 📐 ✂️ 🗃️ 🗄️ 🗑️ 🔐 🔏 🔑 🗝️ 🔨 🪓 ⛏️ ⚒️ 🛠️ 🗡️ ⚔️ 🛡️ 🪚 🔧 🪛 🔩 ⚙️ 🗜️ 🦯 🔗 ⛓️ 🧰 🧲 🪜 ⚗️ 🧪 🧫 🧬 🔬 🔭 💉 🩸 💊 🩹 🩺 🚪 🪞 🪟 🛏️ 🛋️ 🪑 🚽 🚿 🛁 🧴 🧷 🧹 🧺 🧻 🧼 🧽 🧯 🛒 🧾 🎛️ 🔎 🔈 🔉 🔊 📢 📣 📯 🔕 🗿 🪧 🪪")
cats.append(("objects","Objects","catObjects", objs))
syms = S("❗ ❓ ❕ ❔ ‼️ ⁉️ ☑️ ✔️ ❎ ➕ ➖ ➗ ✖️ 🟰 ♾️ 💲 💱 ™️ ©️ ®️ 〰️ ➰ ➿ 🔚 🔙 🔛 🔝 🔜 🔴 🟠 🟡 🟢 🔵 🟣 🟤 ⚫ ⚪ 🟥 🟧 🟨 🟩 🟦 🟪 🟫 ⬛ ⬜ ◼️ ◻️ ◾ ◽ ▪️ ▫️ 🔶 🔷 🔸 🔹 🔺 🔻 💠 🔘 🔳 🔲 ⭕ ⬆️ ↗️ ➡️ ↘️ ⬇️ ↙️ ⬅️ ↖️ ↕️ ↔️ ↩️ ↪️ ⤴️ ⤵️ 🔃 🔄 🔀 🔁 🔂 ▶️ ⏩ ⏭️ ⏯️ ◀️ ⏪ ⏮️ 🔼 ⏫ 🔽 ⏬ ⏸️ ⏹️ ⏺️ 🚫 ⛔ 📛 🚸 ☢️ ☣️ 🔞 📵 🚭 ♻️ ⚜️ 🔱 🔰 ✳️ ✴️ ❇️ ❌ 🆗 🆕 🆙 🆒 🆓 🆘 🆚 🆎 🅰️ 🅱️ 🅾️ 🅿️ ℹ️ Ⓜ️ 🏧 ♿ 🚾 🛗 💹 ⚕️ ☮️ ☯️ ☸️ ✡️ ☪️ 🕉️ ☦️ ✝️ 🛐 ⚛️ 🔯 🕎 ♈ ♉ ♊ ♋ ♌ ♍ ♎ ♏ ♐ ♑ ♒ ♓ ⛎ 🎦 🔅 🔆 📶 📳 📴 ♀️ ♂️ ⚧️ 🔣 🔤 🔡 🔠 🔢")
cats.append(("marks","Symbols","catMarks", syms))
flags_named=[("🏁","chequered flag finish"),("🚩","triangular flag red"),("🎌","crossed flags"),("🏴","black flag"),("🏳️","white flag"),
("🇺🇸","flag united states us usa america"),("🇪🇺","flag european union eu euro"),("🇬🇧","flag united kingdom uk gb britain"),("🇯🇵","flag japan jp"),
("🇨🇳","flag china cn"),("🇩🇪","flag germany de"),("🇫🇷","flag france fr"),("🇮🇹","flag italy it"),("🇪🇸","flag spain es"),("🇨🇦","flag canada ca"),
("🇦🇺","flag australia au"),("🇳🇿","flag new zealand nz"),("🇨🇭","flag switzerland ch"),("🇮🇳","flag india in"),("🇰🇷","flag south korea kr"),
("🇧🇷","flag brazil br"),("🇲🇽","flag mexico mx"),("🇸🇦","flag saudi arabia sa"),("🇦🇪","flag united arab emirates uae ae"),("🇹🇷","flag turkey turkiye tr"),
("🇿🇦","flag south africa za"),("🇸🇬","flag singapore sg"),("🇭🇰","flag hong kong hk"),("🇳🇴","flag norway no"),("🇸🇪","flag sweden se"),
("🇳🇱","flag netherlands nl"),("🇮🇩","flag indonesia id"),("🇲🇾","flag malaysia my"),("🇶🇦","flag qatar qa"),("🇰🇼","flag kuwait kw"),("🇪🇬","flag egypt eg"),
("🇵🇰","flag pakistan pk"),("🇳🇬","flag nigeria ng"),("🇦🇷","flag argentina ar"),("🇺🇳","flag united nations un")]
extra={"📈":"chart up increasing bull rally trend","📉":"chart down decreasing bear dump trend","📊":"bar chart stats volume","🐂":"ox bull bullish","🐻":"bear bearish",
"🚀":"rocket moon pump launch","💎":"gem diamond hands","🐋":"whale","🐳":"whale spouting","🦈":"shark","🔥":"fire hot","💥":"boom collision crash","⚡":"lightning volatility high voltage",
"🛑":"stop sign","⚠️":"warning caution","✅":"check yes done","❌":"cross no cancel","🎯":"target take profit direct hit","🏁":"finish chequered flag","🔔":"bell alert","⏰":"alarm clock","⏳":"hourglass wait",
"💰":"money bag profit","💸":"money with wings loss spend","🪙":"coin crypto","🤑":"money mouth face","🌕":"full moon","🧊":"ice cube freeze","👀":"eyes watch","💯":"hundred points perfect","⭐":"star"}
# The Icons tab's outline glyphs are filed there; an emoji list never repeats one.
import re, os
_src=open(os.path.join(os.path.dirname(sys.argv[1]),'drawings.ts'),encoding='utf-8').read()
_sec=_src[_src.index('export const OUTLINE_CATEGORIES'):_src.index('/** Every glyph the picker can arm')]
OUTLINE=[m.encode().decode('unicode_escape') for m in re.findall(r'"((?:\\u[0-9A-Fa-f]{4})+)"', _sec)]
seen=set(OUTLINE)|{g+'\ufe0f' for g in OUTLINE};out=[]
for cid,label,icon,gl in cats:
    keep=[]
    for g in gl:
        if g in seen or not ok(g): continue
        seen.add(g); keep.append(g)
    out.append((cid,label,icon,keep))
fl=[g for g,_ in flags_named if g not in seen]
for g in fl: seen.add(g)
out.append(("flags","Flags","catFlags",fl))
names={}
for cid,label,icon,gl in out:
    for g in gl:
        base=g.replace('\ufe0f','')
        n=" ".join(unicodedata.name(c).lower() for c in base) if len(base)==1 or not all(0x1F1E6<=ord(c)<=0x1F1FF for c in base) else ""
        n=n.replace("regional indicator symbol letter ","")
        if g in extra: n=(n+" "+extra[g]).strip()
        names[g]=n
for g,n in flags_named: names[g]=n
# The Icons tab's outline glyphs (lib/drawings.ts OUTLINE_CATEGORIES) get their Unicode names too.
import re, os
src=open(os.path.join(os.path.dirname(sys.argv[1]),'drawings.ts'),encoding='utf-8').read()
sec=src[src.index('export const OUTLINE_CATEGORIES'):src.index('/** Every glyph the picker can arm')]
for m in re.findall(r'"((?:\\u[0-9A-Fa-f]{4})+)"', sec):
    g=m.encode().decode('unicode_escape')
    if g not in names: names[g]=" ".join(unicodedata.name(c).lower() for c in g)
def js(s): return json.dumps(s, ensure_ascii=False)
lines=['/*',' * R25 D (owner 07:13): the emoji picker\'s catalogue. GENERATED by scripts/generate-emoji-catalog.py',
' * (`python3 -I scripts/generate-emoji-catalog.py lib/emojiCatalog.ts`): edit the lists there, not this output.',' *',
' * Standard Unicode emoji only (no artwork, no download): each is a character the platform\'s own',' * colour-emoji face paints, on the canvas and in the picker alike. Names are the Unicode character',
' * names (lower-case; flags by ISO name), plus a few trading words, so search needs no data file.',' * Order follows the Unicode emoji groups after a trading-first `Markets` set; a glyph is filed once.',' */',
'export interface EmojiCategorySeed { id: string; label: string; icon: string; glyphs: readonly string[] }','',
'export const EMOJI_CATALOG: readonly EmojiCategorySeed[] = [']
for cid,label,icon,gl in out:
    lines.append(f'  {{ id: {js(cid)}, label: {js(label)}, icon: {js(icon)}, glyphs: [')
    for i in range(0,len(gl),16): lines.append('    '+' '.join(js(g)+',' for g in gl[i:i+16]))
    lines.append('  ] },')
lines.append('];','') if False else lines.append('];')
lines.append('')
lines.append('/** Search words for every glyph the pickers offer (emoji here; the outline set adds its own). */')
lines.append('export const EMOJI_NAMES: Readonly<Record<string, string>> = {')
for g,n in names.items(): lines.append(f'  {js(g)}: {js(n)},')
lines.append('};')
open(sys.argv[1],'w').write("\n".join(lines)+"\n")
print({c:len(g) for c,_,_,g in out}, sum(len(g) for *_,g in out))
