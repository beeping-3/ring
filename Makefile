CXX = g++
CXXFLAGS = -std=c++17 -O3 -Iinclude -Isrc -pthread -static

ifeq ($(OS),Windows_NT)
    TARGET_OS = win
    EXE = .exe
    CXXFLAGS := $(filter-out -static,$(CXXFLAGS)) -D_WIN32_WINNT=0x0A00
    LDFLAGS = -lssl -lcrypto -lws2_32 -lpthread
    RM = del /Q
else
    TARGET_OS = linux
    EXE =
    LDFLAGS = -lssl -lcrypto -lpthread
    RM = rm -f
endif

NODE_SRC = src/$(TARGET_OS)/node.cpp
MINER_SRC = src/$(TARGET_OS)/miner.cpp

all: node$(EXE) miner$(EXE)

node$(EXE): $(NODE_SRC) src/rng.h
	$(CXX) $(CXXFLAGS) $(NODE_SRC) -o node$(EXE) $(LDFLAGS)

miner$(EXE): $(MINER_SRC) src/rng.h
	$(CXX) $(CXXFLAGS) $(MINER_SRC) -o miner$(EXE) $(LDFLAGS)

clean:
	$(RM) node$(EXE) miner$(EXE)