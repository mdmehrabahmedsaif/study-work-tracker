# Work & Study Tracker — সম্পূর্ণ ফ্রি সেটআপ গাইড (বাংলা)

এই প্রজেক্টটি **১০০% ফ্রি**, কোনো ক্রেডিট কার্ড বা আলাদা সার্ভার/Firebase ছাড়াই সরাসরি তোমার **Google Account**-এ চলে।

## প্রজেক্টের ফাইলসমূহ
- `appsscript.json` — Apps Script ম্যানিফেস্ট (`Drive v3`, `Tasks v1`, `Calendar v3` ও `Asia/Dhaka` টাইমজোন)
- `Config.gs` — ডিফল্ট কনফিগারেশন ও Sheet-ভিত্তিক সেটিংস
- `Utils.gs` — Spaced Repetition অ্যালগরিদম (SM-2 + সেমিস্টার ক্যাপ), Load Balancing, Untitled ফিল্টার ও Helper ফাংশন
- `Setup.gs` — ওয়ান-ক্লিক সেটআপ (`initializeProject`), `Study Revisions` Task List ও Calendar তৈরি এবং Auto Trigger
- `DriveSync.gs` — মূল ফোল্ডারের ভেতরের সব `Organized Notes` ফোল্ডার, মাল্টি-অ্যাকাউন্ট **Google Drive Shortcut**, Rename ও Missing ফাইল স্ক্যানার
- `CalendarTaskSync.gs` — Google Tasks + Google Calendar টু-ওয়ে সিঙ্ক (ফোনে টাস্ক টিক দিলেই পরের রিভিশন অটো-শিডিউল!)
- `Code.gs` — অটোমেশন ট্রিগার ও Web App API
- `Index.html` — মোবাইল-ফ্রেন্ডলি ড্যাশবোর্ড (লাইভ কাউন্টডাউন, স্টাডি ট্র্যাকার, ওয়ার্ক ট্র্যাকার ও সেটিংস)

---

## ধাপে ধাপে সেটআপ (মাত্র ৫–৮ মিনিট)

### ধাপ ১: একটি নতুন Google Sheet তৈরি করো
1. [Google Sheets](https://sheets.new) খুলে নাম দাও: `Work Tracker & Study Revisions DB`।
2. মেনু থেকে **`Extensions → Apps Script`** খোলো।

### ধাপ ২: ফাইলগুলো কপি করো
1. বাম পাশে `Project Settings` (⚙️ আইকন) → **"Show `appsscript.json` manifest file in editor"** চালু করো।
2. `Editor`-এ গিয়ে এই ফোল্ডারের `appsscript.json`-এর কনটেন্ট দিয়ে পেস্ট করে সেভ করো (এতে `Drive v3`, `Tasks v1`, `Calendar v3` অটো-চালু হবে)।
3. এরপর একে একে নিচের ফাইলগুলো `+` বাটনে ক্লিক করে তৈরি ও পেস্ট করো:
   - Script ফাইল: `Config`, `Utils`, `Setup`, `DriveSync`, `CalendarTaskSync`, `Code`
   - HTML ফাইল: `Index` (নাম অবশ্যই হুবহু `Index` দেবে)
4. `Ctrl + S` দিয়ে সব সেভ করো।

### ধাপ ৩: প্রথমবার Initialize করো
1. Editor-এর ওপরে ফাংশন ড্রপডাউন থেকে **`initializeProject`** সিলেক্ট করে **`Run`** ক্লিক করো।
2. Google পারমিশন চাইবে → **`Review Permissions`** → নিজের অ্যাকাউন্ট → **`Advanced → Go to ... (unsafe) → Allow`** দাও (নিজের স্ক্রিপ্ট বলেই এই ওয়ার্নিং আসে)।
3. রান শেষ হলে তোমার Sheet-এ `Topics`, `WorkTasks`, `ReviewLogs`, `Settings`, `SyncLogs` ট্যাবগুলো এবং Google Tasks ও Google Calendar-এ **`Study Revisions`** লিস্ট/ক্যালেন্ডার তৈরি হয়ে যাবে!

### ধাপ ৪: Web App হিসেবে ডিপ্লয় করো (যাতে ফোন/পিসি থেকে অ্যাপ হিসেবে ব্যবহার করতে পারো)
1. ওপরে ডান দিকে **`Deploy → New deployment`** ক্লিক করো।
2. Type সিলেক্ট করো: **`Web app`**।
3. সেটিংস দাও:
   - **Execute as:** `Me`
   - **Who has access:** `Only myself` (একদম প্রাইভেট!)
4. **`Deploy`** ক্লিক করে পাওয়া URL-টি বুকমার্ক করে নাও (ফোনে "Add to Home Screen" করলে অ্যাপের মতোই কাজ করবে!)।

### ধাপ ৫: মূল ফোল্ডার ID বসিয়ে টেস্ট ও চালু করো
1. Web App খুলে **`সেটিংস ও অটোমেশন`** ট্যাবে যাও।
2. **`ROOT_FOLDER_ID`** ঘরে তোমার মূল Google Drive ফোল্ডারের **সম্পূর্ণ URL** (বা `folders/` এর পরের ID) পেস্ট করো।
3. **`ORGANIZED_FOLDER_NAMES`** চেক করো (ডিফল্টভাবে ইংরেজি ও বাংলা দুটোই দেওয়া আছে: `Organized Notes,Organize Note,Organized Note,Organize Notes,অরগানাইজ নোট,অরগানাইজড নোট`)।
4. তোমার **`সেমিস্টার শেষের তারিখ`**, **`দিনে সর্বোচ্চ রিভিশন`** এবং **`Calendar ইভেন্টের সময়`** সেট করে **`সেটিংস সেভ করুন`** ক্লিক করো।
5. প্রথমে **`Dry Run টেস্ট`** বাটনে ক্লিক করে দেখে নাও কোন কোন ফাইল ও সাবজেক্ট ঠিকমতো ধরা হয়েছে।
6. সব ঠিক থাকলে **`Auto Trigger চালু`** ক্লিক করো (এবং উপরের **`Sync Now`** বাটনে প্রথমবার সিঙ্ক চালাও)।

---

## মাল্টি-অ্যাকাউন্ট Google Drive এর জন্য জরুরি নিয়ম
- তোমার খাতার **QR Code** ফাইলটির `File ID`-এর ওপর তৈরি, তাই নাম বদলালে বা `Organized Notes` ফোল্ডারে সরালেও **QR Code কখনোই ভাঙবে না।**
- যদি কোনো Google Doc অন্য অ্যাকাউন্টে (যেমন অ্যাকাউন্ট B বা C) থাকে:
  1. ফাইলটিকে মেইন অ্যাকাউন্টের (যেখানে স্ক্রিপ্ট চলছে) সাথে কমপক্ষে **Viewer** (সম্ভব হলে **Editor**) হিসেবে শেয়ার রাখো।
  2. মূল ফোল্ডারের `Organized Notes`-এ সরাসরি রাখো অথবা **Add Shortcut to Drive** দিয়ে শর্টকাট রাখো—আমাদের স্ক্রিপ্ট নিজেই শর্টকাট থেকে আসল ফাইলটি চিনে নেবে!
- কোনো ফাইল যতক্ষণ `Untitled` / `Untitled document` / `অনামক দস্তাবেজ` নামে থাকবে, সিস্টেম সেটাকে **ইগনোর** করবে। রিনেম করে `Organized Notes` ফোল্ডারে নিলেই অটোমেটিক ধরে ফেলবে!

---

## ভবিষ্যতে Firebase / Next.js-এ যেতে চাইলে?
- সব ডেটা সরাসরি তোমার Google Sheet-এ পরিষ্কার টেবিল আকারে থাকে (`Topics`, `WorkTasks`, `ReviewLogs`)।
- পরে চাইলে এই Sheet-টিকে JSON/CSV এক্সপোর্ট করে **Firebase / Supabase**-এ নেওয়া যাবে, অথবা এই Apps Script-কেই ব্যাকগ্রাউন্ড অটোমেশন ইঞ্জিন হিসেবে রেখে সামনে Next.js/React ফ্রন্টএন্ড বসানো যাবে!
