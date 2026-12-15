package com.rubymatrix.xionanything;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;

/*
 * The launcher's way into the game: it starts GameActivity with the
 * launcher's extras. GameActivity loads the APK's libgame_<build>.so for the
 * build the launcher names (GameActivity.EXTRA_BUILD).
 */
public class BuildActivity extends Activity {
    /* The install an app that starts the game (the launcher) names: a String extra, the folder
     * holding FFXiMain.dll. */
    public static final String EXTRA_GAME = "com.rubymatrix.xionanything.GAME";

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        startActivity(new Intent(this, GameActivity.class).putExtras(getIntent()));
        finish();
    }
}
