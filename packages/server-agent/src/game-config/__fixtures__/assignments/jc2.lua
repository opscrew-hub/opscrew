--[[
    Made for OpsCrew's tests, in the shape of Just Cause 2's config.lua.
    Server = { MaxPlayers = 1 }
--]]

Server =
{
    -- The maximum number of players that can be on the server at any given time.
    MaxPlayers                  = 64,
    BindIP                      = "",
    BindPort                    = 7777,
    Name                        = "OpsCrew fixture server",
    Description                 = 'It\'s "ours"',
    Password                    = "{{FAKE:generic-password:jc2}}",
    Announce                    = true,
    IKnowWhatImDoing            = false
}

SyncRate =
{
    Vehicle                     = 75,
    OnFoot                      = 120
}

Player =
{
    -- Where a player starts, when no script says otherwise.
    -- For example: Vector3( 1, 2, 3 )
    SpawnPosition               = Vector3( -6550, 209.5, -3290 ),
    Lives                       = 3
}

World =
{
    Time = 0.5,
    TimeStep = 1; -- per second
    Gravity = { 0, -9.81, 0 },
    ["Weather"] = 0,
    Notes = [[
        Time = 3,
    ]],
}
