<?php

namespace App\Services;

class GeoService
{
    protected const EARTH_RADIUS_METERS = 6371000.0;

    /**
     * Great-circle distance between two coordinates, in meters (haversine).
     */
    public function distanceMeters(float $fromLat, float $fromLng, float $toLat, float $toLng): float
    {
        $fromLatRadians = deg2rad($fromLat);
        $toLatRadians = deg2rad($toLat);
        $latDeltaRadians = deg2rad($toLat - $fromLat);
        $lngDeltaRadians = deg2rad($toLng - $fromLng);

        $haversine = sin($latDeltaRadians / 2) ** 2
            + cos($fromLatRadians) * cos($toLatRadians) * sin($lngDeltaRadians / 2) ** 2;
        $centralAngle = 2 * atan2(sqrt($haversine), sqrt(1 - $haversine));

        return self::EARTH_RADIUS_METERS * $centralAngle;
    }

    /**
     * Score ramp: 5000 within 1 km, 1000 within 10 km, 100 within 100 km,
     * 5 within 1000 km, and zero beyond. Linear decay between the anchors.
     */
    public function scoreForDistance(float $meters): int
    {
        $kilometers = $meters / 1000;
        $anchors = $this->scoreAnchors();
        [$nearestDistance, $nearestScore] = $anchors[0];

        if ($kilometers <= $nearestDistance) {
            return $nearestScore;
        }

        for ($index = 1; $index < count($anchors); $index++) {
            [$lowerDistance, $lowerScore] = $anchors[$index - 1];
            [$upperDistance, $upperScore] = $anchors[$index];

            if ($kilometers <= $upperDistance) {
                $fraction = ($kilometers - $lowerDistance) / ($upperDistance - $lowerDistance);

                return (int) round($lowerScore + $fraction * ($upperScore - $lowerScore));
            }
        }

        return 0;
    }

    /**
     * [distance in km, score] anchors of the score ramp, by ascending distance.
     *
     * @return list<array{float, int}>
     */
    protected function scoreAnchors(): array
    {
        return [
            [1.0, 5000],
            [10.0, 1000],
            [100.0, 100],
            [1000.0, 5],
        ];
    }
}
