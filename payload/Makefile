#   Copyright (C) 2026 ps5stats contributors
#   Licensed under GPL-3.0-or-later (links ps5-payload-dev/sdk)

PS5_HOST ?= ps5
PS5_PORT ?= 9021

ifdef PS5_PAYLOAD_SDK
    include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk
else
    $(error PS5_PAYLOAD_SDK is undefined)
endif

OUT_DIR     := ../out
BUILD_DIR   := build
ELF         := $(OUT_DIR)/ps5stats.elf

BEARSSL_DIR := ../survey/external/bearssl
MINIZ_DIR   := ../survey/external/miniz
SQLITE_DIR  := ../survey/external/sqlite
CERTS_DIR   := ../survey/certs

SRCS        := src/main.c src/common.c src/json.c src/notify.c src/config.c src/net.c src/state.c src/objects.c \
               src/manifest.c src/collect_db.c src/collect_meta.c src/collect_saves.c src/httpd.c \
               src/player_playtime.c src/player_sync.c
OBJS        := $(patsubst src/%.c,$(BUILD_DIR)/%.o,$(SRCS))
OBJS        += $(BUILD_DIR)/device_link.o $(BUILD_DIR)/cJSON.o

BEARSSL_SRCS := $(shell find $(BEARSSL_DIR)/src -name '*.c' | sort)
BEARSSL_OBJS := $(patsubst $(BEARSSL_DIR)/src/%.c,$(BUILD_DIR)/bearssl/%.o,$(BEARSSL_SRCS))
MINIZ_O      := $(BUILD_DIR)/miniz.o
SQLITE_O     := $(BUILD_DIR)/sqlite3.o

TRUST_H      := src/trust_anchors.h
CERT_FILES   := $(wildcard $(CERTS_DIR)/*.pem)

CFLAGS      := -Wall -Werror -O2 -g -Isrc -I$(BEARSSL_DIR)/inc -I$(MINIZ_DIR) -I$(SQLITE_DIR)
BEARSSL_CF  := -O2 -w -DBR_USE_UNIX_TIME=1 -DBR_USE_URANDOM=0 -DBR_RDRAND=0 -I$(BEARSSL_DIR)/inc -I$(BEARSSL_DIR)/src
MINIZ_CF    := -O2 -w -DMINIZ_NO_ARCHIVE_APIS -DMINIZ_NO_STDIO -DMINIZ_NO_TIME -I$(MINIZ_DIR)
SQLITE_CF   := -O2 -w -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION \
               -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_OMIT_WAL=0 -DSQLITE_TEMP_STORE=3

LDFLAGS     := -lSceSystemService -lSceNet -lSceSsl -lSceHttp2 -lSceRandom

.PHONY: all clean test

all: $(ELF)

$(OUT_DIR) $(BUILD_DIR):
	mkdir -p $@

$(TRUST_H): $(CERT_FILES) ../tools/gen_trust_anchors.py
	python3 ../tools/gen_trust_anchors.py $(CERTS_DIR) $(TRUST_H)

$(BUILD_DIR)/%.o: src/%.c $(TRUST_H) | $(BUILD_DIR)
	$(CC) $(CFLAGS) -c -o $@ $<

$(BUILD_DIR)/device_link.o: ../companion/device_link.c ../companion/device_link.h ../companion/psstats_companion.h | $(BUILD_DIR)
	$(CC) $(CFLAGS) -c -o $@ $<

$(BUILD_DIR)/cJSON.o: ../companion/vendor/cjson/cJSON.c ../companion/vendor/cjson/cJSON.h | $(BUILD_DIR)
	$(CC) $(CFLAGS) -Wno-unreachable-code-generic-assoc -c -o $@ $<

$(BUILD_DIR)/bearssl/%.o: $(BEARSSL_DIR)/src/%.c
	mkdir -p $(dir $@)
	$(CC) $(BEARSSL_CF) -c -o $@ $<

$(MINIZ_O): $(MINIZ_DIR)/miniz.c | $(BUILD_DIR)
	$(CC) $(MINIZ_CF) -c -o $@ $<

$(SQLITE_O): $(SQLITE_DIR)/sqlite3.c | $(BUILD_DIR)
	$(CC) $(SQLITE_CF) -c -o $@ $<

$(ELF): $(OBJS) $(BEARSSL_OBJS) $(MINIZ_O) $(SQLITE_O) | $(OUT_DIR)
	$(CC) $(CFLAGS) -o $@ $^ $(LDFLAGS)

clean:
	rm -rf $(BUILD_DIR) $(ELF)

test: $(ELF)
	$(PS5_DEPLOY) -h $(PS5_HOST) -p $(PS5_PORT) $^
