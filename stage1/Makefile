PS5_HOST ?= ps5
PS5_PORT ?= 9021

VERSION := 0.1.1-stage1

ifdef PS5_PAYLOAD_SDK
    include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk
else
    $(error PS5_PAYLOAD_SDK is undefined)
endif

HOST_CC   ?= cc
OUT_DIR   := ../out
BUILD_DIR := build
ELF       := $(OUT_DIR)/psstats-stage1-v0.1.1.elf
SHA       := $(ELF).sha256

ICON_192  := ../server/icons/icon-192.png
ICON_512  := ../server/icons/icon-512.png
HTML_SRC  := web/index.html
ASSETS_H  := $(BUILD_DIR)/stage1_assets.h

SRCS      := src/main.c src/httpd.c src/notify.c src/tile.c
OBJS      := $(patsubst src/%.c,$(BUILD_DIR)/%.o,$(SRCS))

CFLAGS    := -std=c11 -Wall -Wextra -Werror -O2 -g -Isrc -I$(BUILD_DIR)
LDFLAGS   := -lpthread -lSceSystemService -lSceUserService -lSceAppInstUtil -lSceNetCtl -lSceNet

.PHONY: all clean host-test test

all: $(ELF) $(SHA)

$(OUT_DIR) $(BUILD_DIR):
	mkdir -p $@

$(ASSETS_H): tools/gen_assets.py $(HTML_SRC) $(ICON_192) $(ICON_512) | $(BUILD_DIR)
	python3 tools/gen_assets.py $(HTML_SRC) $(ICON_192) $(ICON_512) $(VERSION) $@

$(BUILD_DIR)/%.o: src/%.c $(ASSETS_H) | $(BUILD_DIR)
	$(CC) $(CFLAGS) -c -o $@ $<

$(ELF): $(OBJS) | $(OUT_DIR)
	$(CC) $(CFLAGS) -o $@ $^ $(LDFLAGS)

$(SHA): $(ELF)
	sha256sum $< > $@

host-test:
	HOST_CC="$(HOST_CC)" sh tests/host_test.sh

clean:
	rm -rf $(BUILD_DIR) $(ELF) $(SHA)

test: $(ELF)
	$(PS5_DEPLOY) -h $(PS5_HOST) -p $(PS5_PORT) $^
