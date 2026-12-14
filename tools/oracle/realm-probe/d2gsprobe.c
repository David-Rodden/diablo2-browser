/*
 * d2gsprobe.exe - minimal stand-in for the original D2GS.exe shell (reverse-engineering oracle).
 *
 * Hosts the unmodified 1.13c game DLLs through the closed-realm host library (d2server.dll) using
 * its documented QueryInterface() / D2GSStart() ABI, so the realm-only paths of D2Game.dll (token
 * check, host-supplied character save, save/leave/close callbacks) can be observed directly.
 *
 *   d2gsprobe.exe patch [0] [gameFlags]
 *       Snapshot the game DLL images, start the host library, diff the images (what the host
 *       library patched), create one empty realm game and dump the head of its D2GameStrc.
 *   d2gsprobe.exe serve <seconds> [gameFlags] [kick,endall]
 *       Same, then keep serving TCP 4000. Every client is accepted (FindPlayerToken -> TRUE) and
 *       probe\<CharName>.d2s is delivered as its database character. Every callback is logged
 *       twice: "ENG" = arguments exactly as D2Game.dll passes them (tap on the live table),
 *       "CB" = arguments after the host library adapted them for the shell.
 *
 * gameFlags: 0x00000004 base | 0x00100000 expansion | 0x00200000 ladder | 0x00000800 hardcore |
 *            difficulty << 12. Output: probe\probe.log next to the executable.
 *
 * Must be linked against d2server.dll (static import): Storm.dll, a static import of
 * d2server.dll, has to be mapped at process start. When Storm is brought in by LoadLibrary its
 * DllMain poisons the MPQ crypt table and every MPQ lookup fails.
 */
#include <windows.h>
#include <stdio.h>
#include <stdarg.h>
#include <string.h>

#undef FASTCALL
#define FASTCALL __attribute__((fastcall))

static FILE *g_log;
static CRITICAL_SECTION g_logcs;
static DWORD g_t0;

static void plog(const char *fmt, ...) {
  va_list ap;
  EnterCriticalSection(&g_logcs);
  fprintf(g_log, "[%7lu t%04lx] ", GetTickCount() - g_t0, GetCurrentThreadId());
  va_start(ap, fmt);
  vfprintf(g_log, fmt, ap);
  va_end(ap);
  fputc('\n', g_log);
  fflush(g_log);
  LeaveCriticalSection(&g_logcs);
}

/* ---------------------------------------------------------------- module snapshots */
typedef struct {
  char name[16];
  DWORD rva, size, chars;
  BYTE *copy;
} SecSnap;
typedef struct {
  const char *dll;
  HMODULE h;
  DWORD prefBase;
  int nsec;
  SecSnap sec[12];
} ModSnap;

static ModSnap g_mods[] = {
  {"Fog.dll"}, {"Storm.dll"}, {"D2Lang.dll"}, {"D2CMP.dll"}, {"D2Common.dll"}, {"D2Net.dll"},
  {"D2gfx.dll"}, {"D2Win.dll"}, {"D2sound.dll"}, {"D2Game.dll"}, {"D2Client.dll"},
};
#define NMODS (sizeof(g_mods) / sizeof(g_mods[0]))

static HMODULE g_hServer;
static DWORD g_serverSize;

static DWORD file_pref_base(const char *dll) {
  FILE *f = fopen(dll, "rb");
  DWORD pe = 0, base = 0;
  if (!f) return 0;
  fseek(f, 0x3c, SEEK_SET);
  fread(&pe, 4, 1, f);
  fseek(f, pe + 24 + 28, SEEK_SET);
  fread(&base, 4, 1, f);
  fclose(f);
  return base;
}

static void snapshot_all(void) {
  unsigned i;
  for (i = 0; i < NMODS; i++) {
    ModSnap *m = &g_mods[i];
    IMAGE_DOS_HEADER *dos;
    IMAGE_NT_HEADERS *nt;
    IMAGE_SECTION_HEADER *sh;
    int s;
    m->h = GetModuleHandleA(m->dll);
    if (!m->h) continue;
    m->prefBase = file_pref_base(m->dll);
    dos = (IMAGE_DOS_HEADER *)m->h;
    nt = (IMAGE_NT_HEADERS *)((BYTE *)m->h + dos->e_lfanew);
    sh = IMAGE_FIRST_SECTION(nt);
    m->nsec = nt->FileHeader.NumberOfSections;
    if (m->nsec > 12) m->nsec = 12;
    for (s = 0; s < m->nsec; s++) {
      SecSnap *ss = &m->sec[s];
      memcpy(ss->name, sh[s].Name, 8);
      ss->name[8] = 0;
      ss->rva = sh[s].VirtualAddress;
      ss->size = sh[s].Misc.VirtualSize;
      ss->chars = sh[s].Characteristics;
      ss->copy = (BYTE *)malloc(ss->size);
      memcpy(ss->copy, (BYTE *)m->h + ss->rva, ss->size);
    }
    plog("SNAP %s loaded=%p preferred=%08lx sections=%d", m->dll, m->h, m->prefBase, m->nsec);
  }
}

static void hexrun(char *out, const BYTE *p, DWORD n) {
  DWORD i;
  if (n > 48) n = 48;
  for (i = 0; i < n; i++) sprintf(out + i * 2, "%02x", p[i]);
  out[n * 2] = 0;
}

static void diff_all(void) {
  unsigned i;
  DWORD sLo = (DWORD)g_hServer, sHi = sLo + g_serverSize;
  for (i = 0; i < NMODS; i++) {
    ModSnap *m = &g_mods[i];
    int s;
    if (!m->h) continue;
    for (s = 0; s < m->nsec; s++) {
      SecSnap *ss = &m->sec[s];
      BYTE *live = (BYTE *)m->h + ss->rva;
      int writable = (ss->chars & IMAGE_SCN_MEM_WRITE) != 0;
      DWORD k = 0, nd = 0;
      if (!writable) {
        while (k < ss->size) {
          if (live[k] != ss->copy[k]) {
            DWORD e = k, last = k;
            char a[100], b[100];
            /* merge differences separated by gaps of up to 3 identical bytes */
            while (e < ss->size && e - last <= 3) {
              if (live[e] != ss->copy[e]) last = e;
              e++;
            }
            hexrun(a, ss->copy + k, last - k + 1);
            hexrun(b, live + k, last - k + 1);
            plog("PATCH %s %s va=%08lx len=%lu old=%s new=%s", m->dll, ss->name,
                 m->prefBase + ss->rva + k, last - k + 1, a, b);
            k = last + 1;
            nd++;
          } else {
            k++;
          }
        }
        plog("SECTION %s %s read-only runs=%lu", m->dll, ss->name, nd);
      } else {
        DWORD changed = 0;
        for (k = 0; k + 4 <= ss->size; k += 4) {
          DWORD nv = *(DWORD *)(live + k), ov = *(DWORD *)(ss->copy + k);
          if (nv != ov) {
            changed++;
            if (nv >= sLo && nv < sHi) {
              plog("PTR   %s %s va=%08lx old=%08lx new=%08lx (-> d2server+%05lx)", m->dll, ss->name,
                   m->prefBase + ss->rva + k, ov, nv, nv - sLo);
              nd++;
            }
          }
        }
        plog("SECTION %s %s writable changedDwords=%lu ptrsIntoServer=%lu", m->dll, ss->name,
             changed, nd);
      }
    }
  }
}

/* ---------------------------------------------------------------- d2server ABI */
typedef struct {
  void *fpCloseGame, *fpLeaveGame, *fpGetDatabaseCharacter, *fpSaveDatabaseCharacter;
  void *fpServerLogMessage, *fpEnterGame, *fpFindPlayerToken, *fpSaveDatabaseGuild;
  void *fpUnlockDatabaseCharacter, *fpReserved1, *fpUpdateCharacterLadder;
  void *fpUpdateGameInformation, *fpReserved2, *fpSetGameData, *fpRelockDatabaseCharacter;
  void *fpLoadComplete;
  void *fpReservedDebug[10];
} EVENTCALLBACKTABLE;

typedef void(__cdecl *EventLogFunc)(LPCSTR lpModule, LPCSTR lpFormat, ...);

typedef struct {
  LPCSTR szVersion;
  DWORD dwLibVersion;
  BOOL bStop;
  BOOL bIsNT;
  BOOL bEnablePatch;
  HANDLE hEventInited;
  EventLogFunc fpEventLog;
  FARPROC fpErrorHandle;
  EVENTCALLBACKTABLE *fpCallback;
  BOOL bPreCache;
  DWORD dwIdleSleep, dwBusySleep, dwMaxGame, dwMaxPacketPerSecond;
  DWORD dwGSId, dwACVersion, dwCheckSum0, dwRealCheckSumCount;
  DWORD dwCheckSumArray[16];
  DWORD dwGameDifficultyCount[3][2];
} D2GSINFO;

typedef struct {
  DWORD PlayerMark, dwReserved;
  char CharName[16];
  char AcctName[16];
} PLAYERINFO;

typedef struct {
  DWORD Reserved;
  LPCSTR D2GSLibVer;
  DWORD(__stdcall *D2GSStart)(LPVOID);
  BOOL(__stdcall *D2GSSendDatabaseCharacter)(DWORD dwClientId, LPVOID lpSaveData, DWORD dwSize,
                                             DWORD dwTotalSize, BOOL bLock, DWORD dwReserved1,
                                             PLAYERINFO *lpPlayerInfo, DWORD dwReserved2);
  VOID(__stdcall *D2GSRemoveClientFromGame)(DWORD dwClientId);
  BOOL(__stdcall *D2GSNewEmptyGame)(LPCSTR, LPCSTR, LPCSTR, DWORD, BYTE, BYTE, BYTE, LPWORD);
  VOID(__stdcall *D2GSEndAllGames)(VOID);
  DWORD(__stdcall *D2GSSendClientChatMessage)(DWORD, DWORD, DWORD, LPCSTR, LPCSTR);
  BOOL(__stdcall *D2GSSetTickCount)(int);
  BOOL(__stdcall *D2GSSetACData)(LPCSTR);
  DWORD D2GSUnknown1;
  BOOL(__stdcall *D2GSLoadConfig)(LPCSTR);
  DWORD(__stdcall *D2GSAfterEnd)(void);
  void *(__stdcall *D2GSInitConfig)(void);
  DWORD D2GSDebugGetGameInfo;
  DWORD(__stdcall *D2GSCheckTickCount)(DWORD);
} D2GSINTERFACE;

static D2GSINTERFACE *g_if;
/* Static import on purpose: Storm.dll (a static import of d2server.dll) must be mapped at process
 * start. When Storm is brought in by LoadLibrary its DllMain poisons the MPQ crypt table. */
extern __declspec(dllimport) D2GSINTERFACE *__cdecl QueryInterface(void);
static D2GSINFO g_info;
static EVENTCALLBACKTABLE g_cb;
static int g_serve;

/* pending "database character" deliveries, performed from the main thread like the real shell */
typedef struct {
  volatile LONG used;
  DWORD clientId;
  char charName[32], acct[32];
} Pending;
static Pending g_pending[16];

#define RET() ((unsigned long)__builtin_return_address(0))
static const char *S(const char *p) { return (p && !IsBadStringPtrA(p, 64)) ? p : "(null)"; }

static void FASTCALL cbCloseGame(DWORD wGameId, DWORD a2, DWORD dwTotalEnter, DWORD dwGameLife) {
  plog("CB CloseGame gameId=%lu a2=%lu totalEnter=%lu gameLife=%lu ret=%08lx", wGameId & 0xffff, a2,
       dwTotalEnter, dwGameLife, RET());
}
static void FASTCALL cbLeaveGame(DWORD *lpGameData, DWORD wGameId, DWORD wCharClass, DWORD dwCharLevel,
                                 DWORD dwExpLow, DWORD dwExpHigh, DWORD wCharStatus, LPCSTR lpCharName,
                                 LPCSTR lpCharPortrait, BOOL bUnlock, DWORD dwZero1, DWORD dwZero2,
                                 LPCSTR lpAccountName, DWORD PlayerData, DWORD PlayerMark) {
  char hx[80] = "";
  if (lpCharPortrait && !IsBadReadPtr(lpCharPortrait, 34)) hexrun(hx, (const BYTE *)lpCharPortrait, 34);
  plog("CB LeaveGame gameData=%p gameId=%lu class=%lu level=%lu expLow=%lu expHigh=%lu status=%04lx "
       "char=%s portrait=%s unlock=%d z1=%lu z2=%lu acct=%s playerData=%08lx mark=%08lx ret=%08lx",
       lpGameData, wGameId & 0xffff, wCharClass & 0xffff, dwCharLevel, dwExpLow, dwExpHigh,
       wCharStatus & 0xffff, S(lpCharName), hx, bUnlock, dwZero1, dwZero2, S(lpAccountName), PlayerData,
       PlayerMark, RET());
}
static void FASTCALL cbGetDatabaseCharacter(DWORD *lpGameData, LPCSTR lpCharName, DWORD dwClientId,
                                            LPCSTR lpAccountName) {
  int i;
  plog("CB GetDatabaseCharacter gameData=%p char=%s clientId=%lu acct=%s ret=%08lx", lpGameData,
       S(lpCharName), dwClientId, S(lpAccountName), RET());
  for (i = 0; i < 16; i++) {
    if (InterlockedCompareExchange(&g_pending[i].used, 1, 0) == 0) {
      g_pending[i].clientId = dwClientId;
      lstrcpynA(g_pending[i].charName, S(lpCharName), 32);
      lstrcpynA(g_pending[i].acct, S(lpAccountName), 32);
      InterlockedExchange(&g_pending[i].used, 2);
      break;
    }
  }
}
static void FASTCALL cbSaveDatabaseCharacter(DWORD *lpGameData, LPCSTR lpCharName, LPCSTR lpAccountName,
                                             LPVOID lpSaveData, DWORD dwSize, DWORD PlayerData) {
  char hx[80] = "", path[260];
  FILE *f;
  if (lpSaveData && !IsBadReadPtr(lpSaveData, 24)) hexrun(hx, (const BYTE *)lpSaveData, 24);
  plog("CB SaveDatabaseCharacter gameData=%p char=%s acct=%s data=%p size=%lu head=%s playerData=%08lx "
       "ret=%08lx",
       lpGameData, S(lpCharName), S(lpAccountName), lpSaveData, dwSize, hx, PlayerData, RET());
  if (lpSaveData && dwSize && dwSize < 0x10000 && !IsBadReadPtr(lpSaveData, dwSize)) {
    sprintf(path, "probe\\out-%s.save.bin", S(lpCharName));
    f = fopen(path, "wb");
    if (f) {
      fwrite(lpSaveData, 1, dwSize, f);
      fclose(f);
    }
  }
}
static void __cdecl cbServerLogMessage(DWORD dwCount, LPCSTR lpFormat, ...) {
  char buf[512];
  va_list ap;
  va_start(ap, lpFormat);
  _vsnprintf(buf, sizeof(buf) - 1, S(lpFormat), ap);
  va_end(ap);
  buf[sizeof(buf) - 1] = 0;
  plog("CB ServerLogMessage count=%lu msg=%s", dwCount, buf);
}
static void FASTCALL cbEnterGame(DWORD wGameId, LPCSTR lpCharName, DWORD wCharClass, DWORD dwCharLevel,
                                 DWORD dwZero) {
  plog("CB EnterGame gameId=%lu char=%s class=%lu level=%lu zero=%lu ret=%08lx", wGameId & 0xffff,
       S(lpCharName), wCharClass & 0xffff, dwCharLevel, dwZero, RET());
}
static BOOL FASTCALL cbFindPlayerToken(LPCSTR lpCharName, DWORD dwToken, DWORD wGameId,
                                       LPSTR lpAccountName, DWORD *lpPlayerData, void *u1, void *u2) {
  plog("CB FindPlayerToken char=%s token=%08lx gameId=%lu acctBuf=%p playerDataPtr=%p u1=%p u2=%p "
       "ret=%08lx",
       S(lpCharName), dwToken, wGameId & 0xffff, lpAccountName, lpPlayerData, u1, u2, RET());
  if (!g_serve) return FALSE;
  if (lpAccountName) lstrcpyA(lpAccountName, "probeacct");
  if (lpPlayerData) *lpPlayerData = 0x50524f42; /* 'PROB' marker to trace PlayerData propagation */
  return TRUE;
}
static void FASTCALL cbSaveDatabaseGuild(DWORD a, DWORD b, DWORD c) {
  plog("CB SaveDatabaseGuild %08lx %08lx %08lx ret=%08lx", a, b, c, RET());
}
static void FASTCALL cbUnlockDatabaseCharacter(DWORD *lpGameData, LPCSTR lpCharName, LPCSTR lpAccountName) {
  plog("CB UnlockDatabaseCharacter gameData=%p char=%s acct=%s ret=%08lx", lpGameData, S(lpCharName),
       S(lpAccountName), RET());
}
static void FASTCALL cbReserved1(DWORD a, DWORD b) { plog("CB Reserved1 %08lx %08lx ret=%08lx", a, b, RET()); }
static void FASTCALL cbUpdateCharacterLadder(LPCSTR lpCharName, DWORD wCharClass, DWORD dwCharLevel,
                                             DWORD dwCharExpLow, DWORD dwCharExpHigh, DWORD wCharStatus,
                                             DWORD PlayerMark) {
  plog("CB UpdateCharacterLadder char=%s class=%lu level=%lu expLow=%lu expHigh=%lu status=%04lx "
       "mark=%08lx ret=%08lx",
       S(lpCharName), wCharClass & 0xffff, dwCharLevel, dwCharExpLow, dwCharExpHigh, wCharStatus & 0xffff,
       PlayerMark, RET());
}
static void FASTCALL cbUpdateGameInformation(DWORD wGameId, LPCSTR lpCharName, DWORD wCharClass,
                                             DWORD dwCharLevel) {
  plog("CB UpdateGameInformation gameId=%lu char=%s class=%lu level=%lu ret=%08lx", wGameId & 0xffff,
       S(lpCharName), wCharClass & 0xffff, dwCharLevel, RET());
}
static void FASTCALL cbReserved2(DWORD a, DWORD b, DWORD c) {
  plog("CB Reserved2 %08lx %08lx %08lx ret=%08lx", a, b, c, RET());
}
static DWORD FASTCALL cbSetGameData(void) {
  plog("CB SetGameData ret=%08lx (returning 0x47444154)", RET());
  return 0x47444154; /* 'GDAT' marker to trace GameData propagation */
}
static void FASTCALL cbRelockDatabaseCharacter(DWORD *lpGameData, LPCSTR lpCharName, LPCSTR lpAccountName) {
  plog("CB RelockDatabaseCharacter gameData=%p char=%s acct=%s ret=%08lx", lpGameData, S(lpCharName),
       S(lpAccountName), RET());
}
static void FASTCALL cbLoadComplete(DWORD wGameId, LPCSTR lpCharName, BOOL bExpansion) {
  plog("CB LoadComplete gameId=%lu char=%s expansion=%d ret=%08lx", wGameId & 0xffff, S(lpCharName),
       bExpansion, RET());
}

static void __cdecl geEventLog(LPCSTR lpModule, LPCSTR lpFormat, ...) {
  char buf[1024];
  va_list ap;
  va_start(ap, lpFormat);
  _vsnprintf(buf, sizeof(buf) - 1, lpFormat ? lpFormat : "", ap);
  va_end(ap);
  buf[sizeof(buf) - 1] = 0;
  plog("GE %s: %s", lpModule ? lpModule : "?", buf);
}
static int WINAPI geErrorHandle(void) {
  plog("GE ErrorHandle called");
  return 0;
}

/* ---------------------------------------------------------------- helpers on the stock D2Game image */
static BYTE *g_game; /* D2Game.dll load base */
#define GVA(va) (g_game + ((va) - 0x6fc20000u))

static void dump_bytes(const char *tag, const BYTE *p, DWORD n) {
  DWORD i;
  for (i = 0; i < n; i += 16) {
    char line[80];
    DWORD j;
    for (j = 0; j < 16 && i + j < n; j++) sprintf(line + j * 3, "%02x ", p[i + j]);
    plog("%s +%04lx: %s", tag, i, line);
  }
}

static void dump_game(WORD gameId, const char *tag) {
  DWORD key = *(DWORD *)GVA(0x6fd30c04 + (DWORD)gameId * 4);
  BYTE *pGame;
  plog("%s gameId=%u hashKey=%08lx", tag, gameId, key);
  if (!key || key == 0xffffffff) return;
  pGame = ((BYTE * (__stdcall *)(DWORD)) GVA(0x6fc4aae0))(key); /* GAME_LockGameByKey */
  plog("%s pGame=%p", tag, pGame);
  if (!pGame) return;
  plog("%s wGameId[+28]=%u dwGameData[+20]=%08lx name[+2a]='%.16s' pass[+3a]='%.16s' desc[+4a]='%.32s'",
       tag, *(WORD *)(pGame + 0x28), *(DWORD *)(pGame + 0x20), pGame + 0x2a, pGame + 0x3a, pGame + 0x4a);
  plog("%s bGameType[+6a]=%u b6b=%02x b6c=%02x difficulty[+6d]=%u b6e=%02x expansion[+70]=%lu "
       "ladder[+74]=%lu w78=%04x initSeed[+7c]=%08lx nClients[+8c]=%lu",
       tag, pGame[0x6a], pGame[0x6b], pGame[0x6c], pGame[0x6d], pGame[0x6e], *(DWORD *)(pGame + 0x70),
       *(DWORD *)(pGame + 0x74), *(WORD *)(pGame + 0x78), *(DWORD *)(pGame + 0x7c),
       *(DWORD *)(pGame + 0x8c));
  dump_bytes(tag, pGame, 0xb0);
  LeaveCriticalSection(*(CRITICAL_SECTION **)(pGame + 0x18)); /* GAME_UnlockGame */
}


/* ---------------------------------------------------------------- engine-level callback taps
 * D2Game calls [gpServerCallbacks + slot*4] with its own (1.13c) argument lists, which differ from
 * the shell-level lists in d2server.h. After init we swap every slot of the live table for a naked
 * stub that logs ecx, edx, the return address and the first stack dwords, then tail-jumps to the
 * original d2server.dll wrapper, so engine behaviour is unchanged. */
DWORD g_engOrig[26];
static const char *g_slotName[26] = {"CloseGame", "LeaveGame", "GetDatabaseCharacter", "SaveDatabaseCharacter",
  "ServerLogMessage", "EnterGame", "FindPlayerToken", "SaveDatabaseGuild", "UnlockDatabaseCharacter",
  "Reserved1", "UpdateCharacterLadder", "UpdateGameInformation", "Reserved2", "SetGameData",
  "RelockDatabaseCharacter", "LoadComplete", "dbg0", "dbg1", "dbg2", "dbg3", "dbg4", "slot54", "dbg6",
  "dbg7", "dbg8", "dbg9"};

static void describe(char *out, DWORD v) {
  const char *p = (const char *)v;
  out[0] = 0;
  if (v > 0x10000 && !IsBadReadPtr(p, 16)) {
    int i, ok = 1, n = 0;
    for (i = 0; i < 16 && p[i]; i++, n++)
      if ((unsigned char)p[i] < 32 || (unsigned char)p[i] > 126) { ok = 0; break; }
    if (ok && n >= 2) sprintf(out, "(\"%.16s\")", p);
    else sprintf(out, "(->%08lx %08lx)", ((DWORD *)p)[0], ((DWORD *)p)[1]);
  }
}

void __cdecl eng_log(DWORD slot, DWORD *regs /* pushad block: edi esi ebp esp ebx edx ecx eax */,
                            DWORD *stk /* [0] = return address */) {
  char line[900], d[64];
  int i, n;
  describe(d, regs[6]);
  n = sprintf(line, "ENG %s(+%02lx) ret=%08lx ecx=%08lx%s", g_slotName[slot], slot * 4,
              stk[0] - (DWORD)g_game + 0x6fc20000u, regs[6], d);
  describe(d, regs[5]);
  n += sprintf(line + n, " edx=%08lx%s stack:", regs[5], d);
  for (i = 1; i <= 20; i++) {
    describe(d, stk[i]);
    n += sprintf(line + n, " %08lx%s", stk[i], d);
  }
  plog("%s", line);
  if (slot == 21 && regs[1] > 0x10000 && !IsBadReadPtr((void *)regs[1], 0x80)) {
    BYTE *g = (BYTE *)regs[1];
    plog("ENG   at +54: ebx(status word)=%08lx edi=%08lx esi(pGame)=%p exp[+70]=%lu ladder[+74]=%lu type[+6a]=%u",
         regs[4], regs[0], g, *(DWORD *)(g + 0x70), *(DWORD *)(g + 0x74), g[0x6a]);
  }
}

#define ENG_STUB(N)                                                                                  \
  __attribute__((naked)) static void eng_stub_##N(void) {                                           \
    __asm__("pushal\n"                                                                              \
            "leal 32(%esp), %eax\n"                                                                 \
            "pushl %eax\n"                                                                          \
            "leal 4(%esp), %eax\n"                                                                  \
            "pushl %eax\n"                                                                          \
            "pushl $" #N "\n"                                                                       \
            "call _eng_log\n"                                                                       \
            "addl $12, %esp\n"                                                                      \
            "popal\n"                                                                               \
            "jmp *(_g_engOrig + 4*" #N ")\n");                                                      \
  }
ENG_STUB(0) ENG_STUB(1) ENG_STUB(2) ENG_STUB(3) ENG_STUB(5) ENG_STUB(6) ENG_STUB(7) ENG_STUB(8)
ENG_STUB(9) ENG_STUB(10) ENG_STUB(11) ENG_STUB(12) ENG_STUB(13) ENG_STUB(14) ENG_STUB(15) ENG_STUB(21)
static void (*const g_engStub[26])(void) = {eng_stub_0, eng_stub_1, eng_stub_2, eng_stub_3, 0, eng_stub_5,
  eng_stub_6, eng_stub_7, eng_stub_8, eng_stub_9, eng_stub_10, eng_stub_11, eng_stub_12, eng_stub_13,
  eng_stub_14, eng_stub_15, 0, 0, 0, 0, 0, eng_stub_21, 0, 0, 0, 0};

static void install_engine_taps(void) {
  DWORD *tbl = *(DWORD **)GVA(0x6fd31c3c);
  int i;
  if (!tbl) return;
  for (i = 0; i < 26; i++) {
    g_engOrig[i] = tbl[i];
    if (g_engStub[i] && tbl[i]) tbl[i] = (DWORD)g_engStub[i];
  }
  plog("engine taps installed on table %p", tbl);
}

static void deliver_pending(void) {
  int i;
  for (i = 0; i < 16; i++) {
    if (g_pending[i].used == 2) {
      char path[260];
      FILE *f;
      static BYTE buf[0x4000];
      DWORD n = 0;
      PLAYERINFO pi;
      BOOL ok;
      sprintf(path, "probe\\%s.d2s", g_pending[i].charName);
      f = fopen(path, "rb");
      if (f) {
        n = (DWORD)fread(buf, 1, sizeof(buf), f);
        fclose(f);
      }
      memset(&pi, 0, sizeof(pi));
      pi.PlayerMark = 0x4d41524b; /* 'MARK' */
      lstrcpynA(pi.CharName, g_pending[i].charName, 16);
      lstrcpynA(pi.AcctName, g_pending[i].acct, 16);
      if (n) {
        ok = g_if->D2GSSendDatabaseCharacter(g_pending[i].clientId, buf, n, n, FALSE, 0, &pi, 0x50524f42);
        plog("SHELL SendDatabaseCharacter client=%lu file=%s size=%lu -> %d", g_pending[i].clientId, path,
             n, ok);
      } else {
        ok = g_if->D2GSSendDatabaseCharacter(g_pending[i].clientId, NULL, 0, 0, TRUE, 0, NULL, 1);
        plog("SHELL SendDatabaseCharacter client=%lu NO FILE %s -> reject -> %d", g_pending[i].clientId,
             path, ok);
      }
      InterlockedExchange(&g_pending[i].used, 0);
    }
  }
}

int main(int argc, char **argv) {
  /* same order d2server.dll itself uses (fog, d2win, d2sound, d2gfx, d2game, d2common, d2net, d2lang) */
  static const char *preload[] = {"Fog.dll",    "D2Win.dll",    "D2sound.dll", "D2gfx.dll",
                                  "D2Game.dll", "D2Common.dll", "D2Net.dll",   "D2Lang.dll"};
  unsigned i;
  HANDLE hThread;
  DWORD tid, wr;
  WORD gid = 0;
  BOOL ok;
  int seconds = 0;
  DWORD flags = 0x00100004; /* expansion, normal, softcore, non-ladder */
  IMAGE_NT_HEADERS *nt;

  g_serve = argc > 1 && !strcmp(argv[1], "serve");
  if (argc > 2) seconds = atoi(argv[2]);
  if (argc > 3) flags = strtoul(argv[3], NULL, 0);
  InitializeCriticalSection(&g_logcs);
  g_t0 = GetTickCount();
  g_log = fopen("probe\\probe.log", "w");
  if (!g_log) g_log = stdout;
  plog("d2gsprobe mode=%s seconds=%d flags=%08lx", g_serve ? "serve" : "patch", seconds, flags);

  for (i = 0; i < sizeof(preload) / sizeof(preload[0]); i++) {
    HMODULE h = LoadLibraryA(preload[i]);
    plog("PRELOAD %s -> %p (err %lu)", preload[i], h, h ? 0 : GetLastError());
  }
  g_game = (BYTE *)GetModuleHandleA("D2Game.dll");
  snapshot_all();

  g_hServer = GetModuleHandleA("d2server.dll");
  plog("LOAD d2server.dll -> %p (err %lu)", g_hServer, g_hServer ? 0 : GetLastError());
  if (!g_hServer) return 2;
  nt = (IMAGE_NT_HEADERS *)((BYTE *)g_hServer + ((IMAGE_DOS_HEADER *)g_hServer)->e_lfanew);
  g_serverSize = nt->OptionalHeader.SizeOfImage;
  g_if = QueryInterface();
  plog("QueryInterface -> %p libver='%s' Start=%p SendDB=%p Remove=%p NewGame=%p EndAll=%p", g_if,
       S(g_if->D2GSLibVer), g_if->D2GSStart, g_if->D2GSSendDatabaseCharacter,
       g_if->D2GSRemoveClientFromGame, g_if->D2GSNewEmptyGame, g_if->D2GSEndAllGames);

  g_cb.fpCloseGame = cbCloseGame;
  g_cb.fpLeaveGame = cbLeaveGame;
  g_cb.fpGetDatabaseCharacter = cbGetDatabaseCharacter;
  g_cb.fpSaveDatabaseCharacter = cbSaveDatabaseCharacter;
  g_cb.fpServerLogMessage = cbServerLogMessage;
  g_cb.fpEnterGame = cbEnterGame;
  g_cb.fpFindPlayerToken = cbFindPlayerToken;
  g_cb.fpSaveDatabaseGuild = cbSaveDatabaseGuild;
  g_cb.fpUnlockDatabaseCharacter = cbUnlockDatabaseCharacter;
  g_cb.fpReserved1 = cbReserved1;
  g_cb.fpUpdateCharacterLadder = cbUpdateCharacterLadder;
  g_cb.fpUpdateGameInformation = cbUpdateGameInformation;
  g_cb.fpReserved2 = cbReserved2;
  g_cb.fpSetGameData = cbSetGameData;
  g_cb.fpRelockDatabaseCharacter = cbRelockDatabaseCharacter;
  g_cb.fpLoadComplete = cbLoadComplete;

  memset(&g_info, 0, sizeof(g_info));
  g_info.szVersion = "d2gsprobe";
  g_info.dwLibVersion = 0x010A0304;
  g_info.bIsNT = TRUE;
  g_info.bEnablePatch = TRUE;
  g_info.hEventInited = CreateEventA(NULL, FALSE, FALSE, NULL);
  g_info.fpEventLog = geEventLog;
  g_info.fpErrorHandle = (FARPROC)geErrorHandle;
  g_info.fpCallback = &g_cb;
  g_info.bPreCache = FALSE;
  g_info.dwIdleSleep = 10;
  g_info.dwBusySleep = 30;
  g_info.dwMaxGame = 8;
  g_info.dwMaxPacketPerSecond = 1200;

  hThread = CreateThread(NULL, 0, (LPTHREAD_START_ROUTINE)g_if->D2GSStart, &g_info, 0, &tid);
  plog("D2GSStart thread=%p tid=%04lx", hThread, tid);
  {
    HANDLE hs[2] = {g_info.hEventInited, hThread};
    wr = WaitForMultipleObjects(2, hs, FALSE, 120000);
  }
  plog("init wait -> %lu (0 = inited, 1 = thread exited, 258 = timeout)", wr);
  if (wr != WAIT_OBJECT_0) {
    diff_all();
    fflush(g_log);
    TerminateProcess(GetCurrentProcess(), 3);
  }
  if (g_if->D2GSLoadConfig) {
    char ini[260];
    GetCurrentDirectoryA(200, ini);
    lstrcatA(ini, "\\d2server.ini");
    ok = g_if->D2GSLoadConfig(ini);
    plog("D2GSLoadConfig(%s) -> %d", ini, ok);
  }
  Sleep(500);
  diff_all();

  plog("callback table global [6fd31c3c]=%08lx flag [6fd31c40]=%08lx hashTable [6fd31c24]=%08lx",
       *(DWORD *)GVA(0x6fd31c3c), *(DWORD *)GVA(0x6fd31c40), *(DWORD *)GVA(0x6fd31c24));
  {
    DWORD *tbl = *(DWORD **)GVA(0x6fd31c3c);
    if (tbl && !IsBadReadPtr(tbl, 0x68)) {
      for (i = 0; i < 26; i++) plog("  engine callback[+%02x] = %08lx", i * 4, tbl[i]);
    }
  }

  install_engine_taps();
  ok = g_if->D2GSNewEmptyGame("probegame", "pw", "probe description", flags, 0x11, 0x22, 0x33, &gid);
  plog("D2GSNewEmptyGame(flags=%08lx) -> %d gameId=%u", flags, ok, gid);
  if (ok) dump_game(gid, "GAME");

  if (g_serve) {
    DWORD end = GetTickCount() + (DWORD)seconds * 1000;
    plog("serving for %d seconds", seconds);
    while ((LONG)(end - GetTickCount()) > 0) {
      deliver_pending();
      Sleep(5);
    }
    if (ok) dump_game(gid, "GAME-END");
    if (argc > 4 && strstr(argv[4], "kick")) {
      plog("SHELL D2GSRemoveClientFromGame(2)");
      g_if->D2GSRemoveClientFromGame(2);
      Sleep(1500);
    }
    if (argc > 4 && strstr(argv[4], "endall")) {
      plog("SHELL D2GSEndAllGames()");
      g_if->D2GSEndAllGames();
      Sleep(3000);
      dump_game(gid, "GAME-AFTER-ENDALL");
    }
  }
  plog("done");
  fflush(g_log);
  TerminateProcess(GetCurrentProcess(), 0);
  return 0;
}
