#include "uplink_catchup.h"

#include <assert.h>
#include <stdio.h>

int main(void)
{
    assert(gl_uplink_catchup_limit(3, true, false) == 12);
    assert(gl_uplink_catchup_limit(3, false, true) == 6);
    assert(gl_uplink_catchup_limit(3, false, false) == 3);
    assert(gl_uplink_catchup_limit(3, true, true) == 12);

    assert(gl_uplink_catchup_interval(900, false, true) == 120);
    assert(gl_uplink_catchup_interval(300, false, true) == 120);
    assert(gl_uplink_catchup_interval(120, false, true) == 120);
    assert(gl_uplink_catchup_interval(60, false, true) == 60);
    assert(gl_uplink_catchup_interval(900, false, false) == 900);
    assert(gl_uplink_catchup_interval(3600, false, false) == 3600);
    assert(gl_uplink_catchup_interval(300, true, false) == 60);
    assert(gl_uplink_catchup_interval(900, true, false) == 900);

    puts("uplink_catchup_test: OK");
    return 0;
}
