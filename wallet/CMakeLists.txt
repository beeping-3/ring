cmake_minimum_required(VERSION 3.16)
project(ringcoin-wallet LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(PkgConfig REQUIRED)
pkg_check_modules(SODIUM REQUIRED libsodium)

add_executable(ringcoin-wallet WIN32
  src/main.cpp
  src/crypto.cpp
  src/http.cpp
  src/wallet.cpp
)

target_compile_options(ringcoin-wallet PRIVATE -O2 -Wall -Wextra)

target_link_libraries(ringcoin-wallet PRIVATE
  ${SODIUM_STATIC_LIBRARIES}
  winhttp
  gdi32
  user32
)

target_include_directories(ringcoin-wallet PRIVATE
  ${SODIUM_INCLUDE_DIRS}
)

target_link_options(ringcoin-wallet PRIVATE
  -static
  -static-libgcc
  -static-libstdc++
)
