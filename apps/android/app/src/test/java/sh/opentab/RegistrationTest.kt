package sh.opentab

import android.content.Intent
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RegistrationTest {
    private val day = 86_400_000L
    private val now = 100 * day
    private val saved = Registration("token", now - day, seeded = true, legacy = false)

    @Test fun skipsAnUnchangedRecentRegistration() {
        assertTrue(saved.current("token", now))
        assertFalse(saved.due(now))
    }

    @Test fun retriesARotatedTokenDespiteARecentRenewal() {
        assertFalse(saved.due(now))
        assertFalse(saved.current("rotated", now))
    }

    @Test fun registersWhenAnythingSavedIsMissingOrOld() {
        assertFalse(saved.copy(address = null).current("token", now))
        assertFalse(saved.copy(seeded = false).current("token", now))
        assertFalse(saved.copy(legacy = true).current("token", now))
        assertFalse(saved.copy(renewed = now - 8 * day).current("token", now))
        assertFalse(saved.copy(renewed = 0).current("token", now))
    }

    @Test fun ignoresIntentsReplayedFromRecents() {
        assertTrue(freshIntent(false, Intent.FLAG_ACTIVITY_NEW_TASK))
        assertFalse(freshIntent(false, Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))
        assertFalse(freshIntent(true, Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}
