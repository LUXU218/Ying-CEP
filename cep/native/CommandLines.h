#pragma once
#include <cstdio>
#include <string>
#include <string_view>

// A read can split a UTF-8 character or contain several commands. The pending
// prefix was already scanned, so only search the incoming bytes for newlines.
template<typename Consume>
bool consumeCommandLines(std::string& pending, std::string_view bytes, std::size_t limit, Consume consume) {
    while (!bytes.empty()) {
        const auto end = bytes.find('\n');
        const auto part = bytes.substr(0, end);
        if (pending.size() + part.size() > limit) {
            std::fputs("AeLocalizer command exceeded the message size limit\n", stderr);
            return false;
        }
        if (end == std::string_view::npos) {
            pending.append(part);
            return true;
        }
        auto line = part;
        if (!pending.empty()) {
            pending.append(part);
            line = pending;
        }
        if (line.ends_with('\r')) line.remove_suffix(1);
        if (!consume(line)) return false;
        pending.clear();
        bytes.remove_prefix(end + 1);
    }
    return true;
}
