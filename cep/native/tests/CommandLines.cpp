#include "../CommandLines.h"
#include <cassert>
#include <vector>

int main() {
    std::string pending;
    std::vector<std::string> received;
    const auto save = [&](std::string_view line) {
        received.emplace_back(line);
        return line != "close";
    };
    const std::string input = "float\t素材💡.mp4\r\nhide\n\nopen\tbilibili\n";
    const std::vector<std::string> expected = {"float\t素材💡.mp4", "hide", "", "open\tbilibili"};
    for (std::size_t i = 0; i <= input.size(); ++i) {
        received.clear();
        const std::string_view data(input);
        assert(consumeCommandLines(pending, data.substr(0, i), 16383, save));
        assert(consumeCommandLines(pending, data.substr(i), 16383, save));
        assert(received == expected);
        assert(pending.empty());
    }

    received.clear();
    const std::string payload(1024 * 1024, 'x');
    for (std::size_t start = 0; start < payload.size(); start += 4096) {
        assert(consumeCommandLines(pending, std::string_view(payload).substr(start, 4096), payload.size(), save));
    }
    assert(received.empty());
    assert(consumeCommandLines(pending, "\n", payload.size(), save));
    assert(received.size() == 1 && received.front() == payload);
    assert(!consumeCommandLines(pending, "close\nignored\n", 16383, save));
    assert(received.size() == 2 && received.back() == "close");
    pending.clear();
    assert(consumeCommandLines(pending, "123", 4, save));
    assert(!consumeCommandLines(pending, "45\n", 4, save));
    assert(received.size() == 2);
}
