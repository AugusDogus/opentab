package sh.opentab

import org.junit.Assert.assertEquals
import org.junit.Test

class DevicesTest {
    @Test fun sendsOnlyToOtherAvailableDevices() {
        val browser = Device("mac", "Helium", true, Platform.BROWSER)
        val profile = Profile("Alex Morgan", "here", listOf(
            Device("here", "Pixel", true, Platform.ANDROID),
            browser,
            Device("tablet", "iPad", false, Platform.IOS)
        ))
        assertEquals(listOf(browser), profile.destinations)
    }
}
